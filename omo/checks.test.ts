// Whether what T3 Code relies on in OmO Native still works: a real OmO, driven by T3 Code's own
// adapter, with a scripted model. check.sh puts this file beside the adapter and runs it.
import * as NodeFs from "node:fs";
import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { OmoSettings } from "../settings.ts";
import { OmoAdapterDriver } from "./adapter.ts";

const {
  OMO_CHECK_BIN = "",
  OMO_CHECK_LATE_BIN = "",
  OMO_CHECK_PACKAGE = "",
  OMO_CHECK_DIR = "",
} = process.env;
const MODEL = "claude-fable-5-2";
const SUBAGENTS = 7;
const FILES = 95;

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

const wrong: Array<string> = [];
const verdict = (title: string, isRight: boolean, detail: string) => {
  if (!isRight) wrong.push(title);
  NodeFs.appendFileSync(
    NodePath.join(OMO_CHECK_DIR, "results.txt"),
    `${isRight ? "ok   " : "WRONG"} ${title} | ${detail}\n`,
  );
};

interface ToolCall {
  readonly tool: string;
  readonly input: object;
}
type Reply = { readonly text: string } | { readonly calls: ReadonlyArray<ToolCall> };

/** What the scripted model does, and what it has seen. */
const model = { refusals: 0, answers: 0, together: 0, mostTogether: 0 };
const allTogether = Promise.withResolvers<void>();
/** Set to keep the model's next answers back. `asked` tells that OmO waits for one. */
const holds = new Map<
  "chat" | "memory",
  { readonly asked: () => void; readonly released: Promise<void> }
>();
const holdAnswers = (to: "chat" | "memory" = "chat") => {
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  holds.set(to, { asked: asked.resolve, released: release.promise });
  return {
    asked: Effect.promise(() => asked.promise),
    release: Effect.sync(() => {
      holds.delete(to);
      release.resolve();
    }),
  };
};
const asked: Array<string> = [];
/** How far the main chat and the subagent are that read until OmO compacts their context. */
const readers = { main: { reads: 0, summaries: 0 }, child: { reads: 0, summaries: 0 } };

const echo = (path: string): Reply => ({
  calls: [
    {
      tool: "eval",
      input: {
        language: "js",
        summary: "Echo",
        code: `const r = await tool.bash({ command: "echo ${path}" }); print(r.text);`,
      },
    },
  ],
});

const subagent = (name: string, prompt: string, isBackground: boolean): ToolCall => ({
  tool: "task",
  input: {
    name,
    prompt,
    description: name,
    category: "visual-engineering",
    load_skills: [],
    run_in_background: isBackground,
  },
});

const readNext = (reader: { reads: number }): Reply => {
  reader.reads += 1;
  const path = NodePath.join(OMO_CHECK_DIR, "work", `part-${String(reader.reads)}.txt`);
  return { calls: [{ tool: "read", input: { path } }] };
};

/** Answers once all subagents ask at the same time, or not all of them do within 30 seconds. */
const answerTogether = async (): Promise<Reply> => {
  model.together += 1;
  model.mostTogether = Math.max(model.mostTogether, model.together);
  if (model.together === SUBAGENTS) allTogether.resolve();
  await Promise.race([allTogether.promise, wait(30_000)]);
  model.together -= 1;
  return { text: "CHILD_DONE" };
};

/** Prompts of the main chat name their step as `DO:<step>`; those of subagents never do. */
async function replyTo(messages: string): Promise<Reply> {
  const steps = [...messages.matchAll(/DO:(\w+)/g)];
  const step = steps.at(-1);
  const hasResult = messages.slice(step?.index ?? 0).includes('"tool_result"');
  if (step === undefined) {
    if (messages.includes("CHILD_ECHO")) {
      return hasResult ? { text: "CHILD_DONE" } : echo("/root/.t3kube-check/child");
    }
    if (messages.includes("CHILD_READ")) {
      return readers.child.summaries === 0 ? readNext(readers.child) : { text: "CHILD_DONE" };
    }
    return messages.includes("CHILD_TOGETHER") ? answerTogether() : { text: "ok" };
  }
  switch (step[1]) {
    case "path":
      return hasResult ? { text: "PATH_DONE" } : echo("/root/.t3kube-check/main");
    case "subagent":
      return hasResult
        ? { text: "SUBAGENT_DONE" }
        : { calls: [subagent("path-echo", "CHILD_ECHO", false)] };
    case "compacting":
      return hasResult
        ? { text: "COMPACTING_DONE" }
        : { calls: [subagent("long-reader", "CHILD_READ", false)] };
    case "together":
      return hasResult
        ? { text: "STARTED" }
        : {
            calls: Array.from({ length: SUBAGENTS }, (_, n) =>
              subagent(`together-${String(n)}`, `CHILD_TOGETHER ${String(n)}`, true),
            ),
          };
    case "fill":
      return readers.main.reads < 12 ? readNext(readers.main) : { text: "FILLED" };
    case "steered":
      return { text: "STEER_DONE" };
    case "read":
      if (readers.main.summaries === 0) return readNext(readers.main);
      return { text: messages.includes("STEERED") ? "READ_DONE with the steer" : "READ_DONE" };
    case "ask":
      return hasResult
        ? { text: "ASKED" }
        : {
            calls: [
              {
                tool: "ask_user_question",
                input: {
                  waitForAnswer: false,
                  questions: [
                    {
                      header: "Color",
                      question: "Which color?",
                      multiSelect: false,
                      options: [{ label: "RED" }, { label: "BLUE" }],
                    },
                  ],
                },
              },
            ],
          };
    default:
      model.answers += 1;
      return { text: `ANSWER ${String(model.answers)}` };
  }
}

let nextId = 0;
const newId = (kind: string) => `${kind}_check_${String(nextId++)}`;

const respond = (response: NodeHttp.ServerResponse, name: string, tokens: number, reply: Reply) => {
  const send = (type: string, data: object) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const block = (index: number, content_block: object, delta: object) => {
    send("content_block_start", { index, content_block });
    send("content_block_delta", { index, delta });
    send("content_block_stop", { index });
  };
  response.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", {
    message: {
      id: newId("msg"),
      type: "message",
      role: "assistant",
      model: name,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: tokens, output_tokens: 1 },
    },
  });
  if ("text" in reply) {
    block(0, { type: "text", text: "" }, { type: "text_delta", text: reply.text });
  } else {
    for (const [index, { tool, input }] of reply.calls.entries()) {
      block(
        index,
        { type: "tool_use", id: newId("toolu"), name: tool, input: {} },
        { type: "input_json_delta", partial_json: JSON.stringify(input) },
      );
    }
  }
  send("message_delta", {
    delta: { stop_reason: "text" in reply ? "end_turn" : "tool_use", stop_sequence: null },
    usage: { input_tokens: tokens, output_tokens: 20 },
  });
  send("message_stop", {});
  response.end();
};

const answer = async (body: string, response: NodeHttp.ServerResponse) => {
  const request = JSON.parse(body);
  const messages = JSON.stringify(request.messages ?? []);
  // OmO's memory jobs have a model of their own, and the chat's messages inside another text.
  if (request.model !== MODEL && !/"text":"(\/goal )?(DO:|CHILD_)/.test(messages)) {
    // The job that tidies the memory works in a copy of it, in a process of its own.
    if (messages.includes("/runtime/worktrees/")) {
      holds.get("memory")?.asked();
      await holds.get("memory")?.released;
    }
    return respond(response, request.model, 20_000, { text: "ok" });
  }
  const reader = messages.includes("DO:") ? readers.main : readers.child;
  if (request.model === MODEL && model.refusals > 0) {
    model.refusals -= 1;
    asked.push(`${request.model} refused`);
    response.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
    const message = "This request would exceed your account's rate limit. Please try again later.";
    response.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message } }));
    return;
  }
  asked.push(request.model);
  const tokens = reader.summaries === 0 ? 20_000 + reader.reads * 8_000 : 20_000;
  if (request.tool_choice?.type === "none") {
    reader.summaries += 1;
    if (reader === readers.main) {
      holds.get("chat")?.asked();
      await holds.get("chat")?.released;
    }
    const step = reader === readers.main ? "DO:read" : "CHILD_READ";
    return respond(response, request.model, tokens, { text: `## Summary\nMany files. ${step}` });
  }
  const hasTools = (request.tools ?? []).some(({ name }: { name?: string }) => name === "read");
  if (hasTools && !messages.includes("DO:read")) {
    holds.get("chat")?.asked();
    await holds.get("chat")?.released;
  }
  respond(response, request.model, tokens, hasTools ? await replyTo(messages) : { text: "ok" });
};

const server = NodeHttp.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += String(chunk)));
  request.on("end", () => {
    const { method, url = "" } = request;
    if (method === "POST" && url.includes("/messages") && !url.includes("count_tokens")) {
      void answer(body, response);
    } else response.writeHead(404).end("{}");
  });
});

const prepare = Effect.promise(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const write = (path: string, content: string) => {
    const file = NodePath.join(OMO_CHECK_DIR, path);
    NodeFs.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFs.writeFileSync(file, content);
  };
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  write(
    "agent/models.json",
    JSON.stringify({ providers: { anthropic: { baseUrl, apiKey: "test" } } }),
  );
  // As on a t3kube machine: machine/rootfs/opt/t3kube/libexec/seed and machine/rootfs/.omo.
  write(
    "agent/settings.json",
    JSON.stringify({
      retry: {
        maxRetries: 400,
        maxSameModelWaitMs: 0,
        hintedWaitCapMs: 604_800_000,
        probeBackMaxMs: 691_200_000,
      },
    }),
  );
  write(
    ".omo/omo.jsonc",
    JSON.stringify({
      _migrations: ["2026-08-reasoning-unification"],
      task: { default_concurrency: 0, global_concurrency: 0 },
    }),
  );
  // On a machine it is part of the image, where OmO cannot write.
  NodeFs.chmodSync(NodePath.join(OMO_CHECK_DIR, ".omo"), 0o555);
  for (let part = 1; part <= FILES; part++) {
    const line = (_: unknown, n: number) =>
      `part ${String(part)}, line ${String(n)}: one of the values this file lists for the work, ${String((part * 7919 + n * 104_729) % 1_000_003)}`;
    write(`work/part-${String(part)}.txt`, Array.from({ length: 640 }, line).join("\n"));
  }
  for (const key of Object.keys(process.env)) {
    if (/^(ANTHROPIC|OPENAI|CLIPROXY)_/.test(key)) delete process.env[key];
  }
  const agentDirectory = NodePath.join(OMO_CHECK_DIR, "agent");
  Object.assign(process.env, {
    HOME: NodePath.join(OMO_CHECK_DIR, "home"),
    OMO_CODING_AGENT_DIR: agentDirectory,
    SENPI_CODING_AGENT_DIR: agentDirectory,
  });
});

/** The adapter knows these messages of OmO's by their wording alone. */
const checkWording = () => {
  const text = " has been running for ";
  const files = NodeFs.readdirSync(OMO_CHECK_PACKAGE, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => NodeFs.readFileSync(NodePath.join(entry.parentPath, entry.name), "utf8"))
    .filter((content) => content.includes(text)).length;
  const detail = `"${text}" in ${String(files)} files`;
  verdict("reminders of a running terminal keep their wording", files > 0, detail);
};

/** Whether each job that tidied the memory OmO has for a folder is over. */
const memoryJobs = (folder: string) => {
  const agents = NodePath.join(OMO_CHECK_DIR, "home", ".omo", "memory", "agents");
  return NodeFs.readdirSync(agents, { recursive: true, withFileTypes: true })
    .filter(({ name, parentPath }) => name === "ledger.json" && parentPath.includes(`/${folder}-`))
    .map(({ parentPath }) => NodeFs.existsSync(NodePath.join(parentPath, "outcome.json")));
};

it.live(
  "OmO keeps to what T3 Code relies on",
  () =>
    Effect.gen(function* () {
      yield* prepare;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          server.closeAllConnections();
          server.close();
        }),
      );
      const wakes =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const open = Effect.fnUntraced(function* (
        runtimeMode: "approval-required" | "full-access",
        binaryPath = OMO_CHECK_BIN,
        sessionScope?: Scope.Scope,
        folder = "work",
      ) {
        const adapter = yield* OmoAdapterDriver.create({
          instanceId: ProviderInstanceId.make("omo"),
          displayName: undefined,
          accentColor: undefined,
          environment: [],
          enabled: true,
          config: Schema.decodeSync(OmoSettings)({ binaryPath }),
        }).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) => Queue.offer(wakes, request).pipe(Effect.asVoid),
            take: Queue.take(wakes).pipe(
              Effect.map((request) => ({ request, release: () => {}, settle: () => {} })),
            ),
          }),
        );
        return yield* AdapterHarness.open(adapter, {
          model: `anthropic/${MODEL}`,
          runtimeMode,
          cwd: NodePath.join(OMO_CHECK_DIR, folder),
        }).pipe(Scope.provide(sessionScope ?? (yield* Effect.scope)));
      });

      checkWording();

      yield* Effect.gen(function* () {
        const strict = yield* open("approval-required");
        const turn = yield* (yield* strict.ensureThread()).startTurn("DO:subagent");
        const seen = new Set<string>();
        const reasons = () =>
          strict
            .turnItems(turn)
            .flatMap((item) => (item.type === "approval_request" ? [item.reason ?? ""] : []));
        const isFromSubagent = () => reasons().some((reason) => reason.includes("path-echo"));
        while (seen.size < 10 && !isFromSubagent()) {
          const request = yield* turn
            .awaitRequest(({ id, status }) => status === "pending" && !seen.has(id))
            .pipe(Effect.orElseSucceed(() => undefined));
          if (request === undefined || request.kind === "user_input") break;
          seen.add(request.id);
          yield* turn.respond({ requestId: request.id, decision: "accept" });
        }
        const kinds = strict.requests().map(({ kind }) => kind);
        verdict(
          "without full access its permission prompts are recognized, also those of a subagent",
          isFromSubagent() && !kinds.includes("user_input"),
          `${kinds.join(" ")}, from the subagent ${String(isFromSubagent())}`,
        );
        yield* turn.interrupt();
      }).pipe(Effect.scoped);

      yield* Effect.gen(function* () {
        const late = yield* open("full-access", OMO_CHECK_LATE_BIN);
        const thread = yield* late.ensureThread();
        yield* thread.turn("DO:fill");
        const compaction = holdAnswers();
        const turn = yield* thread.compact();
        yield* compaction.asked;
        yield* turn.steer("DO:steered");
        yield* late.awaitEventOf("steer.updated", ({ status }) => status === "pending");
        yield* compaction.release;
        yield* turn.awaitTerminal();
        const refusals = NodePath.join(OMO_CHECK_DIR, "refused.txt");
        const refused = NodeFs.existsSync(refusals)
          ? NodeFs.readFileSync(refusals, "utf8").trim().split("\n").length
          : 0;
        verdict(
          "a message that OmO refuses because it compacts is sent again",
          late.assistantText(turn).includes("STEER_DONE"),
          `refused ${String(refused)} times, "${late.assistantText(turn)}"`,
        );
      }).pipe(
        Effect.scoped,
        Effect.catch((error) =>
          Effect.sync(() =>
            verdict(
              "a message that OmO refuses because it compacts is sent again",
              false,
              error.message,
            ),
          ),
        ),
      );
      Object.assign(readers.main, { reads: 0, summaries: 0 });

      yield* Effect.gen(function* () {
        // In this folder OmO tidies its memory after each answer, while the chat is still open. As a
        // chat is closed it may not get to it: it quits within two seconds.
        const settings = NodePath.join(OMO_CHECK_DIR, "closed", ".omo", "omo.jsonc");
        NodeFs.mkdirSync(NodePath.dirname(settings), { recursive: true });
        NodeFs.writeFileSync(
          settings,
          JSON.stringify({ memory: { reflection: { trigger: { step_count: 1 } } } }),
        );
        const sessionScope = yield* Scope.fork(yield* Effect.scope);
        const jobsAtStop = yield* Deferred.make<ReadonlyArray<boolean>>();
        // OmO's unit is the control group this check runs in.
        const unit = NodeFs.readFileSync("/proc/self/cgroup", "utf8").trim().split("/").at(-1);
        const closing = yield* open("full-access", OMO_CHECK_BIN, sessionScope, "closed").pipe(
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) => Effect.succeed({ command, args, unit }),
            stop: () =>
              Effect.suspend(() => Deferred.succeed(jobsAtStop, memoryJobs("closed"))).pipe(
                Effect.asVoid,
              ),
          }),
        );
        const job = holdAnswers("memory");
        yield* (yield* closing.ensureThread()).turn("DO:fill");
        const isRunning = yield* job.asked.pipe(
          Effect.as(true),
          Effect.timeout("2 minutes"),
          Effect.orElseSucceed(() => false),
        );
        yield* Scope.close(sessionScope, Exit.void);
        yield* job.release;
        const jobs = yield* Deferred.await(jobsAtStop).pipe(
          Effect.timeout("5 minutes"),
          Effect.orElseSucceed(() => []),
        );
        verdict(
          "OmO finishes tidying its memory after its chat is closed",
          isRunning && jobs.length > 0 && jobs.every(Boolean),
          `running as it was closed ${String(isRunning)}, ${String(jobs.length)} times, ${String(jobs.filter(Boolean).length)} over when its processes were stopped`,
        );
      }).pipe(Effect.scoped);
      Object.assign(readers.main, { reads: 0, summaries: 0 });

      const harness = yield* open("full-access");
      const thread = yield* harness.ensureThread();

      /** Gives each run OmO starts by itself a turn, as T3 Code does, until none is left. */
      const settle = Effect.gen(function* () {
        const isBusy = () => harness.subagents().some(({ status }) => status === "running");
        for (let quiet = 0, n = 0; quiet < 5 && n < 240; n++) {
          yield* Effect.sleep("500 millis");
          quiet = isBusy() ? 0 : quiet + 1;
          if ((yield* Queue.size(wakes)) === 0) continue;
          yield* Queue.take(wakes);
          quiet = 0;
          yield* thread
            .turn("", { message: { createdBy: "agent", creationSource: "provider" } } as never)
            .pipe(Effect.ignore);
        }
      });
      const finish = Effect.fnUntraced(function* (turn: AdapterHarness.TurnHandle) {
        let status = "has no end";
        for (let n = 0; n < 60 && status === "has no end"; n++) {
          status = yield* turn.awaitTerminal().pipe(
            Effect.map((terminal) => terminal.status),
            Effect.orElseSucceed(() => "has no end"),
          );
        }
        const items = harness.turnItems(turn);
        const text = harness.assistantText(turn).replaceAll("\n", " ");
        const kinds = items.map((item) => `${item.type}:${item.status}`);
        const detail = `${status}, "${text.slice(0, 60)}", ${kinds.slice(-4).join(" ")}`;
        return { items, kinds, text, detail };
      });
      const say = Effect.fnUntraced(function* (text: string) {
        const result = yield* finish(yield* thread.startTurn(text));
        yield* settle;
        return result;
      });
      const stop = Effect.fnUntraced(function* (text: string) {
        const { asked, release } = holdAnswers();
        const turn = yield* thread.startTurn(text);
        yield* asked;
        yield* turn.interrupt();
        yield* finish(turn);
        yield* release;
        yield* settle;
      });
      const openRequests = () =>
        harness.requests().filter(({ status }) => status === "pending").length;

      let result = yield* say("DO:path");
      const notices = result.items.flatMap((item) =>
        item.type === "system_notice" ? [item.message] : [],
      );
      verdict(
        "a chat starts without a warning, also about settings OmO cannot write to",
        notices.length === 0,
        notices.join("; ") || "none",
      );
      verdict(
        "full access asks nothing, also about a path OmO cannot look up",
        result.text.includes("PATH_DONE") && harness.requests().length === 0,
        `${result.detail}, asked ${String(harness.requests().length)}`,
      );

      result = yield* say("DO:subagent");
      verdict(
        "nor does a subagent with a name",
        result.text.includes("SUBAGENT_DONE") && harness.requests().length === 0,
        `${result.detail}, asked ${String(harness.requests().length)}`,
      );
      const steps = harness
        .eventsOf("turn_item.updated")
        .flatMap(({ turnItem }) => (turnItem.runId === null ? [turnItem.type] : []));
      verdict(
        "a subagent's chat shows its steps",
        steps.includes("command_execution"),
        [...new Set(steps)].join(" "),
      );

      result = yield* say("DO:together");
      const children = harness.subagents().slice(-SUBAGENTS);
      verdict(
        `${String(SUBAGENTS)} subagents work at once on the model of their role`,
        model.mostTogether === SUBAGENTS &&
          children.every((child) => child.model === `anthropic/${MODEL}`),
        `${String(model.mostTogether)} at once on ${[...new Set(children.map((child) => child.model))].join(" ")}`,
      );

      const before = harness.eventsOf("subagent.updated").length;
      result = yield* say("DO:compacting");
      const states = harness
        .eventsOf("subagent.updated")
        .slice(before)
        .map(({ subagent: { status } }) => status);
      verdict(
        "a subagent that compacts its context stays working until it is done",
        readers.child.summaries > 0 && !states.includes("failed") && states.at(-1) === "completed",
        `compacted ${String(readers.child.summaries)} times, ${[...new Set(states)].join(" ")}`,
      );
      const reasons = NodeFs.readdirSync(NodePath.join(OMO_CHECK_DIR, "agent", "projects"), {
        recursive: true,
        withFileTypes: true,
      })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .flatMap((entry) =>
          NodeFs.readFileSync(NodePath.join(entry.parentPath, entry.name), "utf8").split("\n"),
        )
        .filter((line) => line.includes('"abortSource":"compaction"'))
        .map((line) => JSON.parse(line).message?.errorMessage);
      verdict(
        "its log gives the reason of the pause",
        reasons.length > 0 &&
          reasons.every((reason) => typeof reason === "string" && reason !== ""),
        JSON.stringify(reasons),
      );

      result = yield* say("/goal DO:goal First goal");
      verdict("a goal starts", result.text.includes("ANSWER"), result.detail);
      const answers = result.items.flatMap((item) =>
        item.type === "assistant_message" ? [item.phase] : [],
      );
      verdict(
        "an answer stays visible when the agent goes on after it",
        answers.length > 1 && answers.slice(0, -1).every((phase) => phase === "final_answer"),
        `${String(answers.length)} answers, ${String(answers.filter(Boolean).length)} marked`,
      );
      yield* say("/goal clear");

      yield* stop("/goal DO:goal Second goal");
      result = yield* say("/goal resume");
      verdict("one Resume continues a stopped goal", result.text.includes("ANSWER"), result.detail);
      yield* stop("DO:say Something slow.");
      yield* say("/goal clear");
      result = yield* say("/goal DO:goal Third goal");
      verdict("a new goal starts in a stopped chat", result.text.includes("ANSWER"), result.detail);

      const replacing = yield* thread.startTurn("/goal DO:goal Fourth goal");
      const isAsked = yield* replacing.awaitRequest().pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      const stoppedAt = Date.now();
      yield* replacing.interrupt();
      const took = Date.now() - stoppedAt;
      result = yield* finish(replacing);
      verdict(
        "Stop works at once while OmO asks whether to replace the goal",
        isAsked && took < 3_000,
        `asked ${String(isAsked)}, took ${String(took)} ms, ${result.detail}`,
      );
      yield* settle;
      yield* say("/goal clear");

      asked.length = 0;
      model.refusals = 7;
      result = yield* say("DO:say Something.");
      verdict(
        "a rate limit is waited out on the same model",
        result.text.includes("ANSWER") && asked.every((name) => name.startsWith(MODEL)),
        `${result.detail}, asked ${[...new Set(asked)].join(", ")}`,
      );

      const compaction = holdAnswers();
      const long = yield* thread.startTurn("DO:read");
      yield* compaction.asked;
      yield* long.steer("STEERED: also mention the last file.");
      yield* harness.awaitEventOf("steer.updated", ({ status }) => status === "pending");
      yield* compaction.release;
      result = yield* finish(long);
      verdict(
        "a turn goes on through a compaction",
        result.text.includes("READ_DONE") && result.kinds.includes("compaction:completed"),
        result.detail,
      );
      verdict(
        "a message sent during a compaction is answered in the same turn",
        result.text.includes("with the steer"),
        `steer ${String(harness.eventsOf("steer.updated").at(-1)?.status)}, "${result.text}"`,
      );
      yield* settle;

      result = yield* say("DO:ask");
      verdict(
        "a question stays open after its turn",
        result.text.includes("ASKED") && openRequests() === 1,
        `${result.detail}, open ${String(openRequests())}`,
      );

      assert.deepEqual(wrong, []);
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  1_500_000,
);
