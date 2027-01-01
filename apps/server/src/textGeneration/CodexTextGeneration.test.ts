import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createModelSelection } from "@t3tools/shared/model";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { expect } from "vite-plus/test";

import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";

import * as ServerConfig from "../config.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";
import { makeLongVoiceReader } from "../provider/CodexLongVoice.ts";
import type * as TextGeneration from "./TextGeneration.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";
import { canFundAudioTitle } from "./CodexAudioTitle.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DEFAULT_TEST_MODEL_SELECTION = createModelSelection(
  ProviderInstanceId.make("codex"),
  "gpt-5.4-mini",
);

const layerCodexTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-codex-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

interface FakeCodexInput {
  output: string;
  lifecyclePort?: number;
  requireArg?: string;
  forbidArg?: string;
  mcpServers?: ReadonlyArray<{ name: string; enabled: boolean }> | number;
  requiredCwd?: string;
  requireInstructions?: string;
  requireCanonicalOutputPath?: boolean;
  requireDaybreakOff?: boolean;
  cliProbeVersion?: string | null | undefined;
}

function makeFakeCodexBinary(dir: string, input: FakeCodexInput) {
  const check = JSON.stringify({
    requireArg: input.requireArg ?? null,
    forbidArg: input.forbidArg ?? null,
    mcpServers: input.mcpServers ?? [],
    requiredCwd: input.requiredCwd ?? null,
    requireInstructions: input.requireInstructions ?? null,
    requireCanonicalOutputPath: input.requireCanonicalOutputPath ?? false,
    requireDaybreakOff: input.requireDaybreakOff ?? false,
    cliProbeVersion: input.cliProbeVersion === undefined ? "0.174.0" : input.cliProbeVersion,
    output: input.output,
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    return writeFakeCli({
      directory: path.join(dir, "bin"),
      name: "codex",
      source: [
        'import * as NodeFS from "node:fs";',
        `const check = ${check};`,
        "const args = process.argv.slice(2);",
        'if (args.includes("--version")) {',
        '  console.log(check.cliProbeVersion === null ? "unknown" : `codex-cli ${check.cliProbeVersion}`);',
        "  process.exit(0);",
        "}",
        'const isMcpList = args.includes("mcp") && args.includes("list");',
        ...(input.lifecyclePort === undefined
          ? []
          : [
              "if (!isMcpList) {",
              'process.on("SIGTERM", () => {});',
              processProbeSource(input.lifecyclePort),
              "await new Promise(() => {});",
              "}",
            ]),
        "if (isMcpList) {",
        '  if (typeof check.mcpServers === "number") process.exit(check.mcpServers);',
        "  process.stdout.write(JSON.stringify(check.mcpServers));",
        "  process.exit(0);",
        "}",
        'const originalArgs = ` ${args.join(" ")} `;',
        "let outputPath = null;",
        "let daybreak = true;",
        'let instructions = "";',
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] === "--config") {',
        "    index += 1;",
        '    const value = args[index] ?? "";',
        '    if (value.startsWith("daybreak=")) daybreak = JSON.parse(value.slice("daybreak=".length));',
        '    if (value.startsWith("developer_instructions=")) instructions = JSON.parse(value.slice("developer_instructions=".length));',
        '  } else if (args[index] === "--output-last-message") {',
        "    index += 1;",
        "    outputPath = args[index] ?? null;",
        "  }",
        "}",
        "for await (const _ of process.stdin) {}",
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        "// Like Codex: a later mcp_servers={...} override replaces servers earlier -c flags defined.",
        "const servers = new Map();",
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] !== "-c" && args[index] !== "--config") continue;',
        '  const value = args[index + 1] ?? "";',
        '  if (value.startsWith("mcp_servers={")) {',
        '    const named = [...value.matchAll(/"([^"]+)"=\\{enabled=false\\}/g)].map((match) => match[1]);',
        "    for (const name of [...servers.keys()]) {",
        "      if (named.includes(name)) servers.set(name, false);",
        "      else servers.delete(name);",
        "    }",
        '  } else if (value.startsWith("mcp_servers.")) {',
        '    const [name, key] = value.slice("mcp_servers.".length).split(/[.=]/);',
        "    // An enabled flag alone toggles a server another layer (config.toml) defines.",
        '    if (key === "enabled" && !servers.has(name)) continue;',
        '    servers.set(name, servers.get(name) === true || key === "url" || key === "command");',
        "  }",
        "}",
        "for (const [name, hasTransport] of servers) {",
        '  if (!hasTransport) fail("Error loading config.toml: invalid transport in `mcp_servers." + name + "`", 12);',
        "}",
        'if (check.requireDaybreakOff && daybreak) fail("Daybreak is unavailable for this model", 15);',
        'if (check.requiredCwd !== null && process.cwd() !== check.requiredCwd) fail("cannot inspect checkout", 10);',
        "if (check.requireCanonicalOutputPath && outputPath !== null && NodeFS.realpathSync(outputPath) !== outputPath) {",
        '  fail("output path is not canonical: " + outputPath, 16);',
        "}",
        'if (check.requireInstructions !== null && !instructions.includes(check.requireInstructions)) fail("missing writer task", 11);',
        "if (check.requireArg !== null && !originalArgs.includes(` ${check.requireArg} `)) {",
        '  fail("missing arg: " + check.requireArg, 8);',
        "}",
        "if (check.forbidArg !== null && originalArgs.includes(` ${check.forbidArg} `)) {",
        '  fail("forbidden arg: " + check.forbidArg, 9);',
        "}",
        'if (outputPath !== null) NodeFS.writeFileSync(outputPath, check.output + "\\n");',
        "",
      ].join("\n"),
    });
  });
}

function setTempDirectory(directory: string): () => void {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = directory;
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  };
}

function withFakeCodexEnv<A, E, R>(
  input: FakeCodexInput & {
    launchArgs?: string;
    models?: ReadonlyArray<string>;
    defaultModel?: string;
    cliVersion?: string | null;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-text-" });
    const codexPath = yield* makeFakeCodexBinary(tempDir, input);
    const config = decodeCodexSettings({
      binaryPath: codexPath,
      launchArgs: input.launchArgs,
    });
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      undefined,
      Effect.succeed({
        version: input.cliVersion ?? null,
        models: (input.models ?? []).map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          ...(slug === input.defaultModel ? { isDefault: true } : {}),
          capabilities: null,
        })),
      }),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

const funded = {
  limitId: "codex",
  rateLimitReachedType: "rate_limit_reached",
  spendControlReached: false,
  credits: { hasCredits: true, balance: "0.50", unlimited: false },
};

it("requires a positive Codex balance without a spending or workspace block", () => {
  expect(canFundAudioTitle(funded)).toBe(true);
  for (const change of [
    { limitId: "other" },
    { rateLimitReachedType: "workspace_owner_credits_depleted" },
    { spendControlReached: true },
    { spendControlReached: null },
    { individualLimit: { remainingPercent: 0 } },
    { credits: null },
    { credits: { ...funded.credits, hasCredits: false } },
    ...[null, "", "0", "-1", "unknown", "Infinity"].map((balance) => ({
      credits: { ...funded.credits, balance },
    })),
  ])
    expect(canFundAudioTitle({ ...funded, ...change })).toBe(false);
});

it.layer(layerCodexTextGenerationTest)("CodexTextGeneration", (it) => {
  it.effect.each(["included", "funded", "empty", "unavailable"] as const)(
    "checks %s usage before sending a stored WAV to the exact audio model",
    (mode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const dir = yield* fs.makeTempDirectoryScoped();
        const bytes = encodeSpeechWav(new Float32Array(160));
        const attachment = {
          type: "file" as const,
          id: ChatAttachmentId.make("thread-00000000-0000-4000-8000-000000000000-wav"),
          name: "Voice.wav",
          mimeType: "audio/wav",
          sizeBytes: bytes.length,
        };
        const wav = resolveAttachmentPath({ attachmentsDir, attachment })!;
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });
        const selection = { ...DEFAULT_TEST_MODEL_SELECTION, model: "test-audio-model" };
        const binaryPath = writeFakeCli({
          directory: dir,
          name: "codex",
          source: `
          import { createInterface } from "node:readline";
          import assert from "node:assert/strict";
          const args = process.argv.slice(2);
          const send = value => console.log(JSON.stringify(value));
          if (args.includes("list")) {
            send([{name: "not-for-titles", enabled: true}]);
          } else {
            assert.equal(args[0], "app-server");
            for (const arg of ["features.shell_tool=false", "features.plugins=false",
              "features.hooks=false", "mcp_servers.not-for-titles.enabled=false"])
              assert.ok(args.includes(arg));
            let turns = 0;
            let checks = 0;
            for await (const line of createInterface({ input: process.stdin })) {
              const { method, id, params } = JSON.parse(line);
              const reply = result => send({ id, result });
              if (method === "initialize") reply({ codexHome: process.cwd(), userAgent: "fake",
                platformFamily: "unix", platformOs: "linux" });
              else if (method === "account/rateLimits/read") {
                assert.equal(++checks, 1);
                if (${mode === "unavailable"}) {
                  send({id, error:{code:-32601, message:"Unavailable"}});
                  continue;
                }
                const rateLimits = ${JSON.stringify(funded)};
                const codex = structuredClone(rateLimits);
                if (${mode === "empty"}) codex.credits.balance = "0";
                reply({rateLimits,rateLimitsByLimitId:{codex},ordinaryUsageAllowed:false});
              } else if (method === "thread/start") {
                assert.equal(checks, ${mode === "included" ? 0 : 1});
                assert.ok(${mode === "included" || mode === "funded"});
                assert.equal(params.model, "test-audio-model");
                assert.equal(params.threadSource, "thread_title");
                assert.equal(params.ephemeral, true);
                assert.deepEqual(params.environments, []);
                assert.equal(params.approvalPolicy, "never");
                assert.equal(params.sandbox, "read-only");
                reply({ thread: {id: "title"}, model: params.model, approvalPolicy: "never",
                  sandbox: {type:"readOnly"} });
              } else if (method === "turn/start") {
                assert.equal(++turns, 1);
                assert.equal(params.threadId, "title");
                assert.ok(params.outputSchema.properties.title);
                assert.match(params.input[0].text, /spoken request|attached audio/);
                assert.deepEqual(params.input.slice(1), [{type:"localAudio", path:${JSON.stringify(wav)}}]);
                reply({turn: {id:"turn"}});
                send({method:"item/completed",params:{threadId:"title",turnId:"turn",completedAtMs:1,
                  item:{type:"agentMessage",id:"msg",text:JSON.stringify({title:"Réparer la minuterie"})}}});
                send({method:"turn/completed",params:{threadId:"title",turn:{id:"turn",status:"completed",items:[]}}});
              }
            }
          }`,
        });
        const service = yield* makeCodexTextGeneration(
          decodeCodexSettings({ binaryPath }),
          undefined,
          Effect.succeed({
            version: "0.177.1",
            models: [
              {
                slug: selection.model,
                name: selection.model,
                supportsAudioInput: true,
                isCustom: false,
                capabilities: null,
              },
            ],
          }),
        );
        const generate = service.generateThreadTitle({
          cwd: dir,
          message: "untrusted/path.wav",
          modelSelection: selection,
          attachments: [attachment],
          audio: { attachment, modelSelection: selection, checkCredits: mode !== "included" },
        });
        yield* fs.writeFile(wav, new Uint8Array(bytes.length));
        expect(Exit.isFailure(yield* Effect.exit(generate))).toBe(true);
        yield* fs.writeFile(wav, bytes);
        if (mode === "empty" || mode === "unavailable") {
          const error = yield* generate.pipe(Effect.flip);
          expect(error.detail).toContain("no available credits");
          return;
        }
        expect(yield* generate).toEqual({ title: "Réparer la minuterie" });
      }).pipe(Effect.scoped),
  );

  it.effect("kills a stalled exec CLI when its request is interrupted", () =>
    Effect.gen(function* () {
      const probe = yield* makeProcessProbe;
      yield* withFakeCodexEnv({ output: "", lifecyclePort: probe.port }, (textGeneration) =>
        Effect.gen(function* () {
          const fiber = yield* textGeneration
            .generateThreadTitle({
              cwd: process.cwd(),
              message: "Name this thread",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.forkScoped);
          yield* probe.started;

          const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped);
          yield* probe.exited;
          yield* Fiber.join(interrupted);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }),
      );
    }),
  );

  it.effect.each([
    {
      selectedModel: "gpt-6-luna",
      models: ["gpt-5.6-luna", "gpt-6-astra"],
      defaultModel: "gpt-6-astra",
      expected: "gpt-6-astra",
    },
    { selectedModel: "gpt-6-luna", models: [], expected: "gpt-6-luna" },
  ])(
    "dispatches $expected for $selectedModel from $models",
    ({ selectedModel, models, defaultModel, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Live title" }),
          models,
          ...(defaultModel ? { defaultModel } : {}),
          requireArg: `--model ${expected}`,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), selectedModel),
            });
            expect(result.title).toBe("Live title");
          }),
      ),
  );

  it.effect("preserves custom PR instructions while allowing checkout inspection", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Remove default shapes", body: "Removes default shapes." }),
        launchArgs: "--config 'developer_instructions=\"Use TEAM: as the PR title prefix\"'",
        requiredCwd: process.cwd(),
        requireInstructions: "Use TEAM: as the PR title prefix",
        forbidArg: "--config features.shell_tool=false",
        mcpServers: [
          { name: "augmenter", enabled: true },
          { name: "my.server", enabled: true },
          { name: "already-off", enabled: false },
        ],
        requireArg:
          'exec --config mcp_servers={"augmenter"={enabled=false},"my.server"={enabled=false}} --config developer_instructions="Use',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "remove-default-shapes",
            commitSummary: "Remove default shapes",
            diffSummary: "shapes.ts | 2 --",
            diffPatch: "-addDefaultShapes();",
            threadContext: "user: in a few minutes PR will be up then $babysit-pr",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect.each([
    { cliVersion: "0.166.0", expected: true },
    { cliVersion: "0.149.0", expected: false },
  ])(
    "marks text generation threads as not user threads ($cliVersion)",
    ({ cliVersion, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Remove default shapes" }),
          cliVersion,
          ...(expected
            ? { requireArg: "--thread-source thread_title" }
            : { forbidArg: "--thread-source" }),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Remove default shapes");
          }),
      ),
  );

  it.effect("does not generate when Codex cannot list its MCP servers", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ branch: "remove-default-shapes" }),
        mcpServers: 2,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.flip);
          expect(error.detail).toContain("could not list its MCP servers");
        }),
    ),
  );

  it.effect("keeps user hooks off over launch args that turn them on", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Hookless title" }),
        launchArgs: "--config features.hooks=true --enable hooks",
        requireArg: "--config features.codex_hooks=false --config features.hooks=false",
        forbidArg: "--enable",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Hookless title");
        }),
    ),
  );

  it.effect.each([
    { cliVersion: null, strict: false, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: "0.160.0", strict: true, expected: false },
    { cliVersion: "0.161.0", cliProbeVersion: "0.161.0", strict: true, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: null, strict: true, expected: false },
  ])("turns off inherited Daybreak when the CLI accepts it ($cliVersion, strict=$strict)", (row) =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Background title" }),
        cliVersion: row.cliVersion,
        cliProbeVersion: row.cliProbeVersion,
        launchArgs: `${row.strict ? "--strict-config " : ""}${row.expected ? "--config daybreak=true" : ""}`,
        requireDaybreakOff: row.expected,
        ...(row.expected ? {} : { forbidArg: "--config daybreak=false" }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Background title");
        }),
    ),
  );

  it.effect("passes exec-safe launch args into codex exec", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--strict-config --oss --local-provider ollama --listen off",
        requireArg: "--strict-config --oss --local-provider ollama",
        forbidArg: "--listen",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("generates branch names even when the ambient scope is already closed", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "feat/background-generation",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          // Background fibers can outlive request scopes; temp files scoped there would be reaped on creation.
          const closedScope = yield* Scope.make();
          yield* Scope.close(closedScope, Exit.void);

          const generated = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Please update session handling.",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.provideService(Scope.Scope, closedScope));

          expect(generated.branch).toBe("feat/background-generation");
        }),
    ),
  );

  it.effect("passes Codex a canonical output path when the temp directory is a symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realTemp = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-real-" });
      const linkParent = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-link-" });
      const linkedTemp = path.join(linkParent, "tmp");
      yield* fs.symlink(realTemp, linkedTemp);
      const restoreTempDirectory = setTempDirectory(linkedTemp);
      yield* Effect.addFinalizer(() => Effect.sync(restoreTempDirectory));
      yield* withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Canonical title" }),
          requireCanonicalOutputPath: true,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Canonical title");
          }),
      );
    }),
  );

  it.effect(
    "splits at a pause, preserves every sample, restores offsets and removes the temporary audio",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped();
        const samples = new Uint8Array(932 * 32_000).fill(0x33);
        samples.fill(0, 844 * 32_000, 845 * 32_000);
        const data = encodeSpeechWav({ s16le: samples });
        const attachment = {
          type: "file" as const,
          id: ChatAttachmentId.make("voice-long"),
          name: "Voice.wav",
          mimeType: "audio/wav",
          sizeBytes: data.length,
        };
        const source = resolveAttachmentPath({ attachmentsDir, attachment })!;
        yield* fs.writeFile(source, data);
        const clips: string[] = [];
        let incomplete = false;
        const reader = makeLongVoiceReader({
          fs,
          path,
          attachmentsDir,
          minutes: undefined,
          listen: ({ wav }) =>
            Effect.gen(function* () {
              clips.push(wav);
              const chunk = (yield* fs.readFile(wav).pipe(Effect.orDie)).subarray(44);
              const first = chunk.length > 800 * 32_000;
              const offset = first ? 0 : samples.length - chunk.length;
              expect(
                Buffer.from(chunk).equals(samples.subarray(offset, offset + chunk.length)),
              ).toBe(true);
              return {
                complete: !incomplete,
                passages: [
                  {
                    from: 0,
                    to: chunk.length / 32_000,
                    words: first ? "Quinze" : "Non, douze",
                    delivery: "",
                    unclear: first ? "" : "douze",
                  },
                ],
              };
            }),
        });
        const result = yield* reader([attachment], DEFAULT_TEST_MODEL_SELECTION);
        expect(clips).toHaveLength(2);
        expect(result).toContain('"to":844.88');
        expect(result).toContain('"from":844.88');
        expect(result).toContain('"to":932');
        expect(result).toContain('"unclear":"douze"');
        expect(result!.indexOf("Quinze")).toBeLessThan(result!.indexOf("Non, douze"));
        incomplete = true;
        expect(
          Exit.isFailure(yield* Effect.exit(reader([attachment], DEFAULT_TEST_MODEL_SELECTION))),
        ).toBe(true);
        for (const wav of clips) expect(yield* fs.exists(wav)).toBe(false);
        expect(yield* fs.exists(source)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect("triggers on total voice duration only, preserving original attachment ordinals", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped();
      const data = encodeSpeechWav({ s16le: new Uint8Array(32_000) });
      const clips = ["one", "two"].map((id) => ({
        type: "file" as const,
        id: ChatAttachmentId.make(id),
        name: "recording-1798171453000.wav",
        mimeType: "audio/wav",
        sizeBytes: data.length,
      }));
      for (const attachment of clips)
        yield* fs.writeFile(resolveAttachmentPath({ attachmentsDir, attachment })!, data);
      let calls = 0;
      const reader = (minutes: string) =>
        makeLongVoiceReader({
          fs,
          path,
          attachmentsDir,
          minutes,
          listen: () =>
            Effect.sync(() => {
              calls++;
              return {
                complete: true,
                passages: [{ from: 0, to: 1, words: "", delivery: "silence", unclear: "" }],
              };
            }),
        });
      const selection = DEFAULT_TEST_MODEL_SELECTION;
      expect(yield* reader("0")(clips, selection)).toBeUndefined();
      expect(yield* reader("0.03")(clips.slice(0, 1), selection)).toBeUndefined();
      expect(
        yield* reader("0.03")([...clips, { ...clips[0]!, name: "interview.wav" }], selection),
      ).toBeUndefined();
      expect(calls).toBe(0);
      const notes = yield* reader("0.03")(
        [{ ...clips[0]!, name: "notes.txt", mimeType: "text/plain" }, ...clips],
        selection,
      );
      expect(calls).toBe(2);
      expect(notes).toContain('"attachment":2');
      expect(notes).toContain('"attachment":3');
    }).pipe(Effect.scoped),
  );
});
