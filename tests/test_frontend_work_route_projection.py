"""Work route projection stays a typed owner boundary around the route mount."""
import json
import subprocess
import unittest
from pathlib import Path

_PROJECT = Path(__file__).resolve().parents[1]


class WorkRouteProjectionContractTests(unittest.TestCase):
    def test_dependency_manifest_hashes_the_classic_script(self):
        from scripts.dependency_gate import build_dependency_manifest

        manifest = build_dependency_manifest(_PROJECT)
        entry = next(item for item in manifest["dependencies"] if item["name"] == "prks-work-route-projection")
        self.assertEqual(entry["runtime_files"][0]["path"], "/js/work-route-projection.js")
        self.assertEqual(len(entry["runtime_files"][0]["sha256"]), 64)

    def test_fresh_context_projects_pending_metadata_and_roles(self):
        """A reload starts with empty overlay maps. Pending metadata and a
        pending role already in the durable read show up on the projection."""
        ops = [
            {
                "operation": "SET_WORK_METADATA_FIELD",
                "entity_type": "work",
                "entity_id": "w1",
                "status": "pending",
                "payload": {"field": "title", "value": "Pending title"},
            },
            {
                "operation": "ADD_WORK_PERSON_ROLE",
                "entity_type": "work",
                "entity_id": "w1",
                "status": "pending",
                "payload": {"person_id": "p1", "role_type": "Author", "credit_name": ""},
                "local_context": {
                    "person": {
                        "id": "p1",
                        "first_name": "Ada",
                        "last_name": "Lovelace",
                        "canonical_name": "Ada Lovelace",
                    }
                },
            },
        ]
        script = r"""
        const root = process.argv[1];
        require(root + '/frontend/js/date-format.js');
        require(root + '/frontend/js/work-metadata-state.js');
        require(root + '/frontend/js/work-role-state.js');
        require(root + '/frontend/js/person-metadata-state.js');
        require(root + '/frontend/js/work-route-projection.js');
        const ops = JSON.parse(process.argv[2]);
        const acknowledged = { id: 'w1', title: 'Acknowledged', roles: [] };
        if (globalThis.prksEffectiveWorkSync(acknowledged).title !== 'Acknowledged') {
            throw new Error('fresh metadata map was not empty');
        }
        if (globalThis.prksEffectiveWorkDetailRoles(acknowledged).roles.length !== 0) {
            throw new Error('fresh role map was not empty');
        }
        globalThis.prksSetPendingWorkMetadata(ops);
        globalThis.prksSetPendingWorkRoles(ops);
        globalThis.prksSetPendingPersonNames(ops);
        let effectiveWork = globalThis.prksEffectiveWorkSync(acknowledged);
        effectiveWork = globalThis.prksEffectiveWorkDetailRoles(effectiveWork);
        const ctx = {
            tabId: 'main',
            generation: 1,
            entity: null,
            resource: null,
            isCurrent(token) { return token === 1; },
            setEntity(_type, value) { this.entity = value; },
            getEntity() { return this.entity; },
            setResource(_name, value) { this.resource = value; },
            getResource() { return this.resource; },
        };
        const projection = globalThis.prksProjectWorkRoute({
            workId: 'w1',
            owner: { tabId: 'main', generation: 1 },
            availability: 'ready',
            lifecycle: 'ordinary',
            provenance: 'cache',
            work: acknowledged,
            effectiveWork: effectiveWork,
            recordOpen: false,
        });
        const published = globalThis.prksPublishWorkRouteProjection(ctx, 1, projection);
        const entity = ctx.entity;
        const role = published.effectiveWork && published.effectiveWork.roles && published.effectiveWork.roles[0];
        process.stdout.write(JSON.stringify({
            sameProjection: published === projection,
            effectiveTitle: published.effectiveWork && published.effectiveWork.title,
            roleId: role && role.id,
            roleType: role && role.role_type,
            roleFirst: role && role.first_name,
            entityTitle: entity && entity.title,
            entityRoles: entity && entity.roles ? entity.roles.length : null,
            entityIsEffective: entity === published.effectiveWork,
        }));
        """
        proc = subprocess.run(
            ["node", "-e", script, str(_PROJECT), json.dumps(ops)],
            cwd=_PROJECT,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["sameProjection"])
        self.assertEqual(payload["effectiveTitle"], "Pending title")
        self.assertEqual(payload["roleId"], "p1")
        self.assertEqual(payload["roleType"], "Author")
        self.assertEqual(payload["roleFirst"], "Ada")
        self.assertEqual(payload["entityTitle"], "Acknowledged")
        self.assertEqual(payload["entityRoles"], 0)
        self.assertFalse(payload["entityIsEffective"])

    def test_failed_queue_read_keeps_pending_overlays(self):
        """A rejected listOperations() is not an empty queue. Pending maps
        stay, and metadata hydration is not promoted to ready-and-empty."""
        ops = [
            {
                "operation": "SET_WORK_METADATA_FIELD",
                "entity_type": "work",
                "entity_id": "w1",
                "status": "pending",
                "payload": {"field": "title", "value": "Pending title"},
            },
            {
                "operation": "ADD_WORK_PERSON_ROLE",
                "entity_type": "work",
                "entity_id": "w1",
                "status": "pending",
                "payload": {"person_id": "p1", "role_type": "Author", "credit_name": ""},
                "local_context": {
                    "person": {
                        "id": "p1",
                        "first_name": "Ada",
                        "last_name": "Lovelace",
                        "canonical_name": "Ada Lovelace",
                    }
                },
            },
        ]
        script = r"""
        const fs = require('fs');
        const root = process.argv[1];
        function loadTopLevel(source, name) {
            const at = source.indexOf('async function ' + name + '(');
            const atFn = at === -1 ? source.indexOf('function ' + name + '(') : at;
            if (atFn === -1) throw new Error('missing ' + name);
            const brace = source.indexOf('{', atFn);
            let depth = 0;
            for (let i = brace; i < source.length; i++) {
                if (source[i] === '{') depth += 1;
                else if (source[i] === '}') {
                    depth -= 1;
                    if (depth === 0) {
                        (0, eval)(source.slice(atFn, i + 1));
                        return;
                    }
                }
            }
            throw new Error('unclosed ' + name);
        }
        require(root + '/frontend/js/date-format.js');
        require(root + '/frontend/js/work-metadata-state.js');
        require(root + '/frontend/js/work-role-state.js');
        require(root + '/frontend/js/person-metadata-state.js');
        const app = fs.readFileSync(root + '/frontend/js/app.js', 'utf8');
        loadTopLevel(app, 'prksReadDurableOperations');
        loadTopLevel(app, 'prksApplyReadWorkOperations');
        const ops = JSON.parse(process.argv[2]);
        const acknowledged = { id: 'w1', title: 'Acknowledged', roles: [] };
        globalThis.prksSetPendingWorkMetadata(ops);
        globalThis.prksSetPendingWorkRoles(ops);
        globalThis.prksSync = {
            store: {
                listOperations() { return Promise.reject(new Error('idb blocked')); },
            },
        };
        globalThis.prksRefreshPendingWorkMetadata().then(function () {
            return prksReadDurableOperations();
        }).then(function (read) {
            const applied = prksApplyReadWorkOperations(read);
            const effective = globalThis.prksEffectiveWorkDetailRoles(
                globalThis.prksEffectiveWorkSync(acknowledged));
            const role = effective.roles && effective.roles[0];
            process.stdout.write(JSON.stringify({
                read: read,
                applied: applied,
                title: effective.title,
                roleType: role && role.role_type,
                hydration: globalThis.prksPendingWorkMetadataState(),
            }));
        }).catch(function (error) {
            console.error(error);
            process.exit(1);
        });
        """
        proc = subprocess.run(
            ["node", "-e", script, str(_PROJECT), json.dumps(ops)],
            cwd=_PROJECT,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertIsNone(payload["read"])
        self.assertFalse(payload["applied"])
        self.assertEqual(payload["title"], "Pending title")
        self.assertEqual(payload["roleType"], "Author")
        self.assertEqual(payload["hydration"], "unavailable")
        self.assertNotEqual(payload["hydration"], "ready")


if __name__ == "__main__":
    unittest.main()
