'use strict';

const suites = [
  { name: 'Manifest & Assets', mod: require('./test_manifest_and_assets.js') },
  { name: 'Defaults & Keyword Matching', mod: require('./test_defaults.js') },
  { name: 'Engine, Breakers, Background Mode, HUD & Popup', mod: require('./test_engine_and_background.js') },
  { name: 'v0.3 Background Persistence, Click Retries, E2E Sandbox & UI Reliability', mod: require('./test_v03_background_and_reliability.js') },
  { name: 'v0.3 Stress Marathon, Adversarial Safety, i18n Parity & Multi-Tab Audit', mod: require('./test_v03_stress_and_adversarial.js') },
  { name: 'v1.0 Deep Boundary Stress, Adversarial Fuzzing & Multi-Tab Lifecycle', mod: require('./test_v10_boundary_fuzz.js') },
  { name: 'v1.1 Per-Chat Overrides, Isolated Emergency Stop, MAIN-World BG & Notion UI', mod: require('./test_v11_per_chat_and_notion_ui.js') },
  { name: 'Default Model Lock, Responsive Auto-Switch & Error Stop Guard', mod: require('./test_model_lock.js') },
  { name: 'Omni-MCP Parallel Agent Bridge, @Mention Selector, Draft Guard & 1-Click Pairing', mod: require('./test_omni_agent_bridge.js') }
];

let passed = 0;
let failed = 0;

(async function main() {
  for (const suite of suites) {
    console.log(`\n=== ${suite.name} ===`);
    const cases = [];
    suite.mod.runTests((name, fn) => {
      cases.push({ name, fn });
    });
    for (const c of cases) {
      try {
        await c.fn();
        passed += 1;
        console.log(`  [PASS] ${c.name}`);
      } catch (err) {
        failed += 1;
        console.error(`  [FAIL] ${c.name}`);
        console.error(`         ${err && err.stack ? err.stack : err}`);
      }
    }
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed})`);
  process.exit(failed > 0 ? 1 : 0);
})();
