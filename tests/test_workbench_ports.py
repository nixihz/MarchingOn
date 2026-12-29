import json
import os
from pathlib import Path
import subprocess
import unittest


REPOSITORY = Path(__file__).resolve().parents[1]


class WorkbenchPortTests(unittest.TestCase):
    def probe(self, environment, mode="start", conflict=None):
        harness = r"""
import {readFileSync} from 'node:fs';
import {SourceTextModule, SyntheticModule, createContext} from 'node:vm';
const input = JSON.parse(process.env.PORT_GUARD_CASE);
const observed = {ports: [], messages: [], exitCode: 0};
const context = createContext({
  process: {argv:['node','guard',input.mode],env:input.environment,
    set exitCode(value) {observed.exitCode=value;},
    exit(value) {observed.exitCode=value;throw new Error('exit');}},
  console:{error(value){observed.messages.push(String(value));}},setTimeout,clearTimeout,
});
const net = new SyntheticModule(['createServer'], function() {
  this.setExport('createServer', () => {
    const listeners={};
    return {
      once(name,callback){listeners[name]=callback;},
      close(callback){callback?.();},
      listen({port},callback){
        observed.ports.push(port);
        if(port===input.conflict)listeners.error({code:'EADDRINUSE'});
        else callback();
      },
    };
  });
},{context});
const source = new SourceTextModule(readFileSync(process.env.PORT_GUARD_SOURCE,'utf8'),{context});
await source.link(name=>{if(name!=='node:net')throw new Error(name);return net;});
try{await source.evaluate();}catch(error){if(error.message!=='exit')throw error;}
console.log(JSON.stringify(observed));
"""
        result = subprocess.run(
            ["node", "--experimental-vm-modules", "--input-type=module", "-e", harness],
            env={**os.environ, "PORT_GUARD_SOURCE": str(REPOSITORY / "tools/check-workbench-ports.mjs"),
                 "PORT_GUARD_CASE": json.dumps({"environment": environment, "mode": mode, "conflict": conflict})},
            text=True, capture_output=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_normal_profile_retains_ports_and_override(self):
        self.assertEqual(self.probe({})["ports"], [4140, 4146])
        self.assertEqual(self.probe({"MARCHINGON_PORT": "4240"})["ports"], [4240, 4146])
        self.assertEqual(self.probe({}, mode="dev")["ports"], [4140, 4146, 5173])

    def test_demo_checks_own_ports_and_stops_at_conflict(self):
        environment = {"MARCHINGON_REHEARSAL": "builder-tool-demo"}
        self.assertEqual(self.probe(environment)["ports"], [4141, 4147])
        first = self.probe(environment, conflict=4141)
        self.assertEqual(first["ports"], [4141])
        self.assertEqual(first["exitCode"], 1)
        second = self.probe(environment, conflict=4147)
        self.assertEqual(second["ports"], [4141, 4147])
        self.assertEqual(second["exitCode"], 1)
        self.assertIn("task stop 可能同时停止", second["messages"][0])

    def test_demo_rejects_api_provider_collision_before_binding(self):
        result = self.probe({"MARCHINGON_REHEARSAL": "builder-tool-demo", "MARCHINGON_PORT": "4147"})
        self.assertEqual(result["ports"], [])
        self.assertEqual(result["exitCode"], 1)


if __name__ == "__main__":
    unittest.main()
