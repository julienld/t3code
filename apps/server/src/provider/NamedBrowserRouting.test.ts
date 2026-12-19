import * as NodeAssert from "node:assert/strict";
import { it } from "vite-plus/test";

import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";

it.each([false, true])(
  "honors the explicitly named permitted browser with preview=%s",
  (browser) => {
    const context = buildCodexAdditionalContext({ model: "test" }, { browser, device: false });
    const instructions = Object.entries(context)
      .filter(([key]) => key.startsWith("t3_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");
    NodeAssert.match(
      instructions,
      /the browser the user explicitly names if permitted by this session/,
    );
    NodeAssert.match(instructions, /report if that browser is unavailable or denied/);
    NodeAssert.equal(Boolean(context.t3_code_tools), browser);
  },
);
