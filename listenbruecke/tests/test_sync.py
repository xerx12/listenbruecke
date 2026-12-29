"""Durable reconciliation tests using independent in-memory provider lists."""

import asyncio
import sqlite3
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

from listenbruecke.models import ConnectorError, Item, UnsupportedOperation
from listenbruecke.store import Store
from listenbruecke.sync import SyncEngine


class FakeConnector:
    def __init__(self, *items):
        self.items = {item.uid: item for item in items}
        self.calls = []
        self.counter = 0
        self.unavailable = False
        self.fail_add_after_write = False
        self.fail_update_before_write = False
        self.fail_update_after_write = False
        self.rename_replaces_uid = False

    async def get_items(self, list_id):
        if self.unavailable:
            raise ConnectorError("Quelle nicht erreichbar.")
        return list(self.items.values())

    async def add_item(self, list_id, name, description="", completed=False):
        self.calls.append(("add", name, description, completed))
        self.counter += 1
        item = Item(f"new-{id(self)}-{self.counter}", name, description, completed)
        self.items[item.uid] = item
        if self.fail_add_after_write:
            self.fail_add_after_write = False
            raise ConnectorError("Antwort nach dem Schreiben unterbrochen.")
        return item

    async def update_item(self, list_id, item, **values):
        self.calls.append(("update", item.uid, values))
        if self.fail_update_before_write:
            self.fail_update_before_write = False
            raise ConnectorError("Schreiben unterbrochen.")
        if not item.editable and any(key in values for key in ("name", "description")):
            raise UnsupportedOperation("Geschützter Rezeptbestandteil.")
        new = replace(item, **values)
        if self.rename_replaces_uid and new.name != item.name:
            new = replace(new, uid=item.uid + "-renamed")
            del self.items[item.uid]
        self.items[new.uid] = new
        if self.fail_update_after_write:
            self.fail_update_after_write = False
            raise ConnectorError("Antwort nach Änderung unterbrochen.")
        return new

    async def delete_item(self, list_id, item):
        self.calls.append(("delete", item.uid))
        if not item.deletable:
            raise UnsupportedOperation("Geschützter Rezeptbestandteil.")
        self.items.pop(item.uid, None)

    def change(self, uid, **values):
        self.items[uid] = replace(self.items[uid], **values)


class SyncTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.directory.name))
        self.engine = SyncEngine(self.store)
        self.targets = [{"provider": name, "list_id": "list"} for name in ("a", "b")]

    async def asyncTearDown(self):
        self.store.close()
        self.directory.cleanup()

    async def run_pair(self, a, b, **kwargs):
        return await self.engine.run(self.targets, {"a": a, "b": b}, **kwargs)

    def restart(self):
        self.store.close()
        self.store = Store(Path(self.directory.name))
        self.engine = SyncEngine(self.store)

    async def test_union_normalizes_exact_labels_and_preserves_occurrences_and_quantity(self):
        a = FakeConnector(Item("a1", "  MILCH  ", "½ l"), Item("a2", "Milch", "½ l"), Item("a3", "Brot"))
        b = FakeConnector(Item("b1", "milch", "½ l"), Item("b2", "Eier", "6 Stück"))
        result = await self.run_pair(a, b)
        self.assertEqual(result["added"], 3)
        self.assertEqual(len(a.items), 4)
        self.assertEqual(len(b.items), 4)
        self.assertEqual(sum(item.description == "½ l" for item in b.items.values()), 2)
        self.assertTrue(any(item.description == "6 Stück" for item in a.items.values()))
        again = await self.run_pair(a, b)
        self.assertEqual((again["added"], again["updated"]), (0, 0))

    async def test_historical_completed_ignored_until_explicitly_reopened(self):
        a, b = FakeConnector(Item("old", "Milch", completed=True)), FakeConnector()
        self.assertEqual((await self.run_pair(a, b))["added"], 0)
        self.assertFalse(b.items)
        self.restart()
        a.change("old", completed=False)
        self.assertEqual((await self.run_pair(a, b))["added"], 1)
        self.assertFalse(next(iter(b.items.values())).completed)

    async def test_completion_and_reopen_propagate_both_ways_across_restart(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        a.change("a", completed=True)
        await self.run_pair(a, b)
        self.assertTrue(b.items["b"].completed)
        self.restart()
        self.assertEqual((await self.run_pair(a, b))["updated"], 0)
        self.assertTrue(a.items["a"].completed)
        b.change("b", completed=False)
        await self.run_pair(a, b)
        self.assertFalse(a.items["a"].completed)

    async def test_same_bring_list_exposed_through_ha_is_blocked_before_writes(self):
        targets = [{"provider": "bring", "list_id": "native"}, {"provider": "homeassistant", "list_id": "todo.bring"}]
        a = FakeConnector(Item("same-uuid", "Milch"), Item("extra", "Eier"))
        b = FakeConnector(Item("same-uuid", "Milch"))
        with self.assertRaises(ConnectorError):
            await self.engine.run(targets, {"bring": a, "homeassistant": b})
        self.assertEqual(a.calls + b.calls, [])

    async def test_concurrent_conflicting_edits_never_overwrite_either_side(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        a.change("a", name="Hafermilch")
        b.change("b", name="Sojamilch")
        result = await self.run_pair(a, b)
        self.assertFalse(result["ok"])
        self.assertEqual((a.items["a"].name, b.items["b"].name), ("Hafermilch", "Sojamilch"))
        self.assertEqual(a.calls + b.calls, [])

    async def test_manually_aligned_pending_conflict_can_be_resolved(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        a.change("a", name="Hafermilch")
        b.fail_update_before_write = True
        with self.assertRaises(ConnectorError):
            await self.run_pair(a, b)
        b.change("b", name="Sojamilch")
        self.assertFalse((await self.run_pair(a, b))["ok"])
        a.change("a", name="Sojamilch")
        self.assertTrue((await self.run_pair(a, b))["ok"])
        self.assertEqual((a.items["a"].name, b.items["b"].name), ("Sojamilch", "Sojamilch"))

    async def test_failed_source_read_never_becomes_empty_list_or_deletion(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        a.unavailable = True
        with self.assertRaises(ConnectorError):
            await self.run_pair(a, b, propagate_deletions=True)
        self.assertEqual(a.calls + b.calls, [])
        self.assertIn("b", b.items)

    async def test_deletions_off_suppress_removed_copy_without_resurrection(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        del a.items["a"]
        await self.run_pair(a, b)
        self.restart()
        b.change("b", completed=True)
        await self.run_pair(a, b)
        self.assertFalse(a.items)
        self.assertIn("b", b.items)
        self.assertEqual(a.calls + b.calls, [])

    async def test_deletions_on_remove_other_copies_and_remain_retired(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        del a.items["a"]
        self.assertEqual((await self.run_pair(a, b, propagate_deletions=True))["removed"], 1)
        self.restart()
        self.assertEqual((await self.run_pair(a, b, propagate_deletions=True))["added"], 0)
        self.assertFalse(a.items or b.items)

    async def test_extension_preserves_exact_ledger_and_never_overwrites_a_destination(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        old_key = self.engine.state_key(self.targets)
        state = self.store.get(old_key)
        record = next(iter(state["records"].values()))
        record.update(suppressed=["b:list"], creating={"b:list": {"before": ["b"], "fields": record["fields"]}},
                      updating={"a:list": {"uid": "a", "before": ["a"], "fields": record["fields"]}})
        state["ignored"] = {"a:list": ["history"]}
        state["records"]["retired"] = {**record, "retired": True}
        self.store.set(old_key, state)
        extended = [*self.targets, {"provider": "cookidoo", "list_id": "shopping"}]
        self.assertTrue(self.engine.extend_targets(self.targets, extended))
        copied = self.store.get(self.engine.state_key(extended))
        self.assertEqual(copied["records"], state["records"])
        self.assertEqual(copied["ignored"], state["ignored"])
        self.assertEqual(copied["joining"], {"cookidoo:shopping": ["a:list", "b:list"]})
        self.assertEqual(self.store.get(old_key), state)
        copied["sentinel"] = "newer destination"
        self.store.set(self.engine.state_key(extended), copied)
        self.assertFalse(self.engine.extend_targets(self.targets, extended))
        self.assertEqual(self.store.get(self.engine.state_key(extended)), copied)
        self.assertFalse(self.engine.extend_targets(self.targets, self.targets))
        self.assertFalse(self.engine.extend_targets(self.targets, self.targets[:1]))
        replacement = [self.targets[0], {"provider": "c", "list_id": "other"}]
        self.assertFalse(self.engine.extend_targets(self.targets, replacement))

    async def test_join_adopts_live_matches_one_to_one_preserving_duplicate_occurrences(self):
        a = FakeConnector(Item("a1", "Milch", "1 l"), Item("a2", "Milch", "1 l"))
        b = FakeConnector(Item("b1", "Milch", "1 l"), Item("b2", "Milch", "1 l"))
        await self.run_pair(a, b)
        a.calls.clear(); b.calls.clear()
        c = FakeConnector(Item("c1", "MILCH", "1 l"), Item("c2", "Milch", "1 l"), Item("c3", "Milch", "1 l"))
        extended = [*self.targets, {"provider": "cookidoo", "list_id": "shopping"}]
        self.engine.extend_targets(self.targets, extended)
        result = await self.engine.run(extended, {"a": a, "b": b, "cookidoo": c})
        self.assertEqual((result["added"], result["updated"]), (2, 0))
        self.assertEqual((len(a.items), len(b.items), len(c.items)), (3, 3, 3))
        self.assertFalse(c.calls)
        joined = self.store.get(self.engine.state_key(extended))
        self.assertNotIn("joining", joined)
        self.assertEqual(len(joined["records"]), 3)
        self.restart()
        again = await self.engine.run(extended, {"a": a, "b": b, "cookidoo": c})
        self.assertEqual((again["added"], again["updated"]), (0, 0))

    async def test_extension_commits_selection_with_ledger_or_rolls_both_back(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        extended = [*self.targets, {"provider": "cookidoo", "list_id": "shopping"}]
        old_settings = {"enabled": True, "targets": self.targets}
        new_settings = {"enabled": True, "targets": extended}
        self.store.set("sync_settings", old_settings)
        destination = self.engine.state_key(extended)
        self.store._db.execute("CREATE TRIGGER reject_new_ledger BEFORE INSERT ON settings "
            f"WHEN NEW.key='{destination}' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END")
        self.store._db.commit()
        with self.assertRaises(sqlite3.DatabaseError):
            self.engine.extend_targets(self.targets, extended, settings=new_settings)
        self.assertEqual(self.store.get("sync_settings"), old_settings)
        self.assertIsNone(self.store.get(destination))
        self.store._db.execute("DROP TRIGGER reject_new_ledger")
        self.store._db.commit()
        self.assertTrue(self.engine.extend_targets(self.targets, extended, settings=new_settings))
        self.assertEqual(self.store.get("sync_settings"), new_settings)
        self.assertIn("joining", self.store.get(destination))
        self.store.set(destination, {"sentinel": "existing destination"})
        self.assertFalse(self.engine.extend_targets(self.targets, extended, settings=old_settings))
        self.assertEqual(self.store.get(destination), {"sentinel": "existing destination"})
        self.assertEqual(self.store.get("sync_settings"), old_settings)

    async def test_join_matches_current_completed_refs_and_ignores_unmatched_history(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        a.change("a", completed=True)
        b.change("b", completed=True)
        c = FakeConnector(Item("matching", "Milch", completed=True), Item("historic", "Alt", completed=True))
        extended = [*self.targets, {"provider": "cookidoo", "list_id": "shopping"}]
        self.engine.extend_targets(self.targets, extended)
        result = await self.engine.run(extended, {"a": a, "b": b, "cookidoo": c})
        self.assertEqual((result["added"], result["updated"]), (0, 0))
        state = self.store.get(self.engine.state_key(extended))
        self.assertEqual(len(state["records"]), 1)
        self.assertIn("historic", state["ignored"]["cookidoo:shopping"])
        self.assertEqual(next(iter(state["records"].values()))["refs"]["cookidoo:shopping"], "matching")

    async def test_join_never_reuses_retired_records_or_records_with_no_live_old_ref(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        state_key = self.engine.state_key(self.targets)
        state = self.store.get(state_key)
        old_id = next(iter(state["records"]))
        record = state["records"][old_id]
        record["retired"] = True
        state["records"]["missing"] = {**record, "retired": False,
            "refs": {"a:list": "gone-a", "b:list": "gone-b"}, "suppressed": ["a:list", "b:list"]}
        self.store.set(state_key, state)
        c = FakeConnector(Item("c", "Milch"))
        extended = [*self.targets, {"provider": "cookidoo", "list_id": "shopping"}]
        self.engine.extend_targets(self.targets, extended)
        await self.engine.run(extended, {"a": a, "b": b, "cookidoo": c})
        result = self.store.get(self.engine.state_key(extended))
        self.assertNotIn("cookidoo:shopping", result["records"][old_id]["refs"])
        self.assertNotIn("cookidoo:shopping", result["records"]["missing"]["refs"])
        self.assertTrue(any(record["refs"].get("cookidoo:shopping") == "c"
                            for key, record in result["records"].items() if key not in (old_id, "missing")))

    async def test_join_marker_survives_failed_reads_and_ambiguous_prior_creates(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector()
        b.fail_add_after_write = True
        with self.assertRaises(ConnectorError):
            await self.run_pair(a, b)
        original_uid = next(iter(b.items))
        b.items["duplicate"] = Item("duplicate", "Milch")
        c = FakeConnector(Item("c", "Milch"))
        extended = [*self.targets, {"provider": "cookidoo", "list_id": "shopping"}]
        self.engine.extend_targets(self.targets, extended)
        c.unavailable = True
        with self.assertRaises(ConnectorError):
            await self.engine.run(extended, {"a": a, "b": b, "cookidoo": c})
        self.assertIn("joining", self.store.get(self.engine.state_key(extended)))
        c.unavailable = False
        result = await self.engine.run(extended, {"a": a, "b": b, "cookidoo": c})
        self.assertFalse(result["ok"])
        self.assertIn("joining", self.store.get(self.engine.state_key(extended)))
        self.assertFalse(c.calls)
        del b.items["duplicate"]
        self.restart()
        result = await self.engine.run(extended, {"a": a, "b": b, "cookidoo": c})
        self.assertTrue(result["ok"])
        self.assertNotIn("joining", self.store.get(self.engine.state_key(extended)))
        record = next(iter(self.store.get(self.engine.state_key(extended))["records"].values()))
        self.assertEqual(record["refs"]["b:list"], original_uid)
        self.assertEqual(record["refs"]["cookidoo:shopping"], "c")
        self.assertEqual(len(b.items), 1)
        self.assertFalse(c.calls)

    async def test_join_does_not_restore_orphaned_records_into_an_empty_new_list(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        a.items.clear(); b.items.clear()
        c = FakeConnector()
        extended = [*self.targets, {"provider": "cookidoo", "list_id": "shopping"}]
        self.engine.extend_targets(self.targets, extended)
        for _ in range(2):
            result = await self.engine.run(extended, {"a": a, "b": b, "cookidoo": c})
            self.assertEqual(result["added"], 0)
            self.assertFalse(c.items)
            self.restart()

    async def test_old_pending_deletion_cannot_remove_or_reimport_a_new_sources_item(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        a.items.clear()
        c = FakeConnector(Item("c", "Milch"))
        extended = [*self.targets, {"provider": "cookidoo", "list_id": "shopping"}]
        self.engine.extend_targets(self.targets, extended)
        for _ in range(2):
            result = await self.engine.run(extended, {"a": a, "b": b, "cookidoo": c}, propagate_deletions=True)
            self.assertFalse(result["ok"])
            self.assertEqual((result["added"], result["removed"]), (0, 0))
            self.assertEqual(set(c.items), {"c"})
            self.assertIn("joining", self.store.get(self.engine.state_key(extended)))
            self.restart()

    async def test_provider_diagnostics_count_real_reads_and_bidirectional_writes_only(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Brot"))
        result = await self.run_pair(a, b)
        self.assertEqual(result["providers"], {
            "a": {"read": 1, "added": 1, "updated": 0, "removed": 0},
            "b": {"read": 1, "added": 1, "updated": 0, "removed": 0}})
        a.change("a", completed=True)
        b.change("b", completed=True)
        result = await self.run_pair(a, b)
        self.assertEqual(result["providers"], {
            "a": {"read": 2, "added": 0, "updated": 1, "removed": 0},
            "b": {"read": 2, "added": 0, "updated": 1, "removed": 0}})
        del a.items["a"]
        result = await self.run_pair(a, b, propagate_deletions=True)
        self.assertEqual(result["providers"]["b"]["removed"], 1)
        self.assertEqual(result["providers"]["a"]["removed"], 0)

    async def test_immutable_recipe_checkbox_syncs_but_quantity_and_delete_conflict(self):
        a = FakeConnector(Item("recipe", "Mehl", "250 g", editable=False, deletable=False))
        b = FakeConnector(Item("custom", "Mehl", "250 g"))
        await self.run_pair(a, b)
        b.change("custom", completed=True)
        await self.run_pair(a, b)
        self.assertTrue(a.items["recipe"].completed)
        b.change("custom", description="300 g")
        result = await self.run_pair(a, b)
        self.assertFalse(result["ok"])
        self.assertEqual(a.items["recipe"].description, "250 g")
        b.change("custom", description="250 g")
        del b.items["custom"]
        result = await self.run_pair(a, b, propagate_deletions=True)
        self.assertFalse(result["ok"])
        self.assertIn("recipe", a.items)

    async def test_recipe_source_name_and_quantity_edits_flow_outward_without_recipe_writes(self):
        a = FakeConnector(Item("recipe", "Mehl", "250 g", editable=False, deletable=False))
        b = FakeConnector(Item("copy", "Mehl", "250 g"))
        await self.run_pair(a, b)
        a.change("recipe", name="Dinkelmehl", description="500 g")
        result = await self.run_pair(a, b)
        self.assertTrue(result["ok"])
        self.assertEqual(b.items["copy"].fields(), a.items["recipe"].fields())
        self.assertEqual(result["providers"]["a"]["updated"], 0)
        self.assertEqual(result["providers"]["b"]["updated"], 1)
        self.assertFalse(a.calls)
        self.restart()
        again = await self.run_pair(a, b)
        self.assertEqual((again["added"], again["updated"]), (0, 0))

    async def test_recipe_source_quantity_and_remote_checkbox_merge_without_readonly_label_write(self):
        a = FakeConnector(Item("recipe", "Mehl", "250 g", editable=False, deletable=False))
        b = FakeConnector(Item("copy", "Mehl", "250 g"))
        await self.run_pair(a, b)
        a.change("recipe", description="500 g")
        b.change("copy", completed=True)
        result = await self.run_pair(a, b)
        self.assertTrue(result["ok"])
        self.assertEqual(a.items["recipe"].fields(), {"name": "Mehl", "description": "500 g", "completed": True})
        self.assertEqual(b.items["copy"].fields(), a.items["recipe"].fields())
        self.assertEqual(a.calls, [("update", "recipe", {"completed": True})])

    async def test_recipe_source_change_cannot_overwrite_another_protected_recipe(self):
        a = FakeConnector(Item("a", "Mehl", "250 g", editable=False, deletable=False))
        b = FakeConnector(Item("b", "Mehl", "250 g", editable=False, deletable=False))
        await self.run_pair(a, b)
        a.change("a", description="500 g")
        result = await self.run_pair(a, b)
        self.assertFalse(result["ok"])
        self.assertEqual((a.items["a"].description, b.items["b"].description), ("500 g", "250 g"))
        self.assertFalse(a.calls + b.calls)

    async def test_unknown_create_adopts_one_candidate_after_restart_without_retry(self):
        a, b = FakeConnector(Item("a", "Milch", "1 l")), FakeConnector()
        b.fail_add_after_write = True
        with self.assertRaises(ConnectorError):
            await self.run_pair(a, b)
        self.assertEqual(len(b.items), 1)
        self.restart()
        result = await self.run_pair(a, b)
        self.assertTrue(result["ok"])
        self.assertEqual(len([call for call in b.calls if call[0] == "add"]), 1)
        self.assertEqual(len(b.items), 1)

    async def test_ambiguous_create_candidates_stay_conflicted_without_more_writes(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector()
        b.fail_add_after_write = True
        with self.assertRaises(ConnectorError):
            await self.run_pair(a, b)
        b.items["duplicate"] = Item("duplicate", "Milch")
        before = list(b.calls)
        self.restart()
        result = await self.run_pair(a, b)
        self.assertFalse(result["ok"])
        self.assertEqual(b.calls, before)
        self.assertEqual(len(b.items), 2)

    async def test_unknown_create_with_no_candidate_never_blindly_retries(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector()
        b.fail_add_after_write = True
        with self.assertRaises(ConnectorError):
            await self.run_pair(a, b)
        b.items.clear()
        self.assertFalse((await self.run_pair(a, b))["ok"])
        self.assertEqual(len([call for call in b.calls if call[0] == "add"]), 1)

    async def test_pending_create_freezes_target_so_new_item_cannot_be_misattributed(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector()
        b.fail_add_after_write = True
        with self.assertRaises(ConnectorError):
            await self.run_pair(a, b)
        b.items.clear()
        a.items["a-second"] = Item("a-second", "Milch")
        result = await self.run_pair(a, b)
        self.assertFalse(result["ok"])
        self.assertFalse(b.items)
        self.assertEqual(len([call for call in b.calls if call[0] == "add"]), 1)

    async def test_bring_rename_replacement_uid_is_persisted_and_not_duplicated(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        b.rename_replaces_uid = True
        await self.run_pair(a, b)
        a.change("a", name="Hafermilch")
        await self.run_pair(a, b)
        self.assertNotIn("b", b.items)
        self.assertEqual(b.items["b-renamed"].name, "Hafermilch")
        self.restart()
        result = await self.run_pair(a, b)
        self.assertEqual((result["added"], result["updated"]), (0, 0))

    async def test_partial_updates_eventually_converge_after_restart(self):
        connectors = {name: FakeConnector(Item(name, "Milch")) for name in ("a", "b", "c")}
        targets = [{"provider": name, "list_id": "list"} for name in connectors]
        await self.engine.run(targets, connectors)
        connectors["a"].change("a", completed=True)
        connectors["c"].fail_update_before_write = True
        with self.assertRaises(ConnectorError):
            await self.engine.run(targets, connectors)
        self.assertTrue(connectors["b"].items["b"].completed)
        self.assertFalse(connectors["c"].items["c"].completed)
        self.restart()
        await self.engine.run(targets, connectors)
        self.assertTrue(all(next(iter(connector.items.values())).completed for connector in connectors.values()))

    async def test_uncertain_bring_rename_adopts_replacement_uid_without_duplicates(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        b.rename_replaces_uid = True
        await self.run_pair(a, b)
        a.change("a", name="Hafermilch")
        b.fail_update_after_write = True
        with self.assertRaises(ConnectorError):
            await self.run_pair(a, b)
        self.assertEqual(b.items["b-renamed"].name, "Hafermilch")
        self.restart()
        result = await self.run_pair(a, b)
        self.assertTrue(result["ok"])
        self.assertEqual((result["added"], result["updated"]), (0, 0))
        self.assertEqual((len(a.items), len(b.items)), (1, 1))

    async def test_edit_during_unconfirmed_update_is_a_conflict_not_an_overwrite(self):
        a, b = FakeConnector(Item("a", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        a.change("a", name="Hafermilch")
        b.fail_update_before_write = True
        with self.assertRaises(ConnectorError):
            await self.run_pair(a, b)
        b.change("b", name="Sojamilch")
        self.restart()
        result = await self.run_pair(a, b)
        self.assertFalse(result["ok"])
        self.assertEqual((a.items["a"].name, b.items["b"].name), ("Hafermilch", "Sojamilch"))

    async def test_account_generation_never_reuses_previous_accounts_item_refs(self):
        a, b = FakeConnector(Item("old-account", "Milch")), FakeConnector(Item("b", "Milch"))
        await self.run_pair(a, b)
        self.store.set("account_generation", 1)
        a.items = {"new-account": Item("new-account", "Eier")}
        result = await self.run_pair(a, b)
        self.assertEqual(result["added"], 2)
        self.assertEqual({item.name for item in a.items.values()}, {"Milch", "Eier"})


if __name__ == "__main__":
    unittest.main()
