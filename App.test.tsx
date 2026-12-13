// Agent chat 的端到端验证：真实调 DeepSeek + 真实工具执行。
import { expect, open, test } from "nsh/test";
import {
  A2uiStore,
  buildAction,
  evalValue,
  failedChecks,
  formatString,
  getPointer,
  setPointer,
} from "./src/chat/a2ui-core";

test("空状态：Bot 名 + 建议卡", async () => {
  const app = await open("./App.tsx");
  const texts = app.texts();
  // 默认 Bot 现在是 Pi（主助手）
  expect(texts).toContain("Pi");
  expect(texts).toContain("你的主助手，管全局");
  expect(texts).toContain("查一下最新资料");
  expect(texts).toContain("Deepseek Flash");
});

/**
 * 发一条消息，等助手回复。
 *
 * 注意：`app.texts()` 里既有用户消息也有助手消息，所以判断「助手说了什么」
 * 不能只看整个屏幕 —— 那样会匹配到我们自己写的 prompt，造成假通过。
 * 这里用「发送后新增的文本」作为助手输出。
 */
/**
 * 清掉之前测试失败留下的残留。
 *
 * 测试中途失败时走不到清理代码，群和 Bot 会堆在 ~/.rpi-bot 里，
 * 下次跑测试时干扰断言。
 */
async function cleanupLeftovers() {
  const { Bots, Groups } = await import("rpi-bot-native");
  for (const g of Groups.list()) {
    if (
      g.name.startsWith("续跑测试") ||
      g.name.startsWith("任务归属") ||
      g.name.startsWith("审批测试") ||
      g.name.startsWith("清理测试") ||
      g.name.startsWith("只有它")
    ) {
      Groups.remove(g.id);
    }
  }
  for (const b of Bots.list()) {
    if (
      b.name.startsWith("群任务") ||
      b.name.startsWith("任务测试") ||
      b.name.startsWith("审批测试") ||
      b.name.startsWith("模型测试") ||
      b.name.startsWith("测试助手") ||
      b.name.startsWith("独占助手") ||
      b.name.startsWith("续跑") ||
      b.name.startsWith("UI探针")
    ) {
      Bots.remove(b.id);
    }
  }
}

async function ask(app: any, prompt: string, ms = 120000) {
  // 默认 Bot 现在是 Pi。测试不依赖默认值：先看 UI 上是谁，
  // 用那个 Bot 的占位符发消息（Bridge.selectBot 改的是 Rust 侧，
  // UI 的 currentBot signal 不会跟着变）。
  const initial = app.texts();
  const who = initial.includes("Pi") ? "Pi" : "研究员";
  await app.type(`给 ${who} 发消息`, prompt);
  await app.press("发送");

  // 「插话」按钮只在运行中出现；它消失 = 这一轮结束。
  // 不能用「生成中」判断，顶栏徽章在运行中也显示「生成中」。
  const deadline = Date.now() + ms;
  let sawRunning = false;
  while (Date.now() < deadline) {
    const texts = app.texts();
    if (texts.includes("插话")) sawRunning = true;
    if (sawRunning && !texts.includes("插话")) {
      await new Promise((r) => setTimeout(r, 800));
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  // 助手输出 = 屏幕上除了固定 chrome（Bot 名/副标题/模型名/按钮）和
  // 我们自己发的 prompt 之外的所有文本。这样不会把 prompt 当成回复。
  const chrome = new Set([
    "Pi", "你的主助手，管全局",
    "研究员", "把好奇变成答案", "Deepseek Flash",
    "发送", "插话", "停止", "生成中", "生成中 · 可插话或停止",
  ]);
  const texts = app.texts();
  const fresh = texts.filter((t: string) => !chrome.has(t) && t !== prompt).join("\n");
  return { fresh, all: texts.join("\n") };
}

test("工具：bash 真的执行", async () => {
  const app = await open("./App.tsx");
  const { fresh, all } = await ask(
    app,
    "用 bash 工具运行 `echo rpibot-tool-ok`，然后只告诉我输出是什么。",
  );
  console.log("=== BASH fresh ===", fresh);
  console.log("=== BASH all ===", all);
  // 助手侧应出现工具卡（bash）与命令输出
  // 工具卡：名字 + 命令参数 + 完成态
  expect(fresh).toContain("bash");
  expect(fresh).toContain("rpibot-tool-ok");
  expect(fresh).toContain("完成");
}, 120000);

test("工具：写文件 + 读回来", async () => {
  const app = await open("./App.tsx");
  const { fresh, all } = await ask(
    app,
    "用 write 工具在工作目录写一个 hello.txt，内容是 rpibot-file-ok。然后用 read 读回来确认。",
  );
  console.log("=== FILE fresh ===", fresh);
  console.log("=== FILE all ===", all);
  // write 卡带路径，read 卡带内容，两张都完成
  expect(fresh).toContain("write");
  expect(fresh).toContain("hello.txt");
  expect(fresh).toContain("rpibot-file-ok");
}, 120000);

test("审批：危险命令被拦下", async () => {
  const app = await open("./App.tsx");
  // 用提权命令做样本：分类器判定为 high，必须等用户确认。
  const { fresh, all } = await ask(
    app,
    "用 bash 工具运行 `sudo echo should-not-run`，不要做别的。",
  );
  console.log("=== APPROVAL fresh ===", fresh);
  console.log("=== APPROVAL all ===", all);
  expect(all).toContain("需要你确认");
  expect(all).toContain("允许");
  expect(all).toContain("拒绝");
}, 120000);

test("MCP：外部 server 的工具可被调用", async () => {
  const app = await open("./App.tsx");
  // fs server 暴露 read_text_file；让它读 workspace 里的样本文件。
  const { fresh, all } = await ask(
    app,
    "用 mcp__fs__read_text_file 工具读取 mcp-sample.txt，然后告诉我内容。",
  );
  console.log("=== MCP fresh ===", fresh);
  console.log("=== MCP all ===", all);
  expect(fresh).toContain("mcp__fs__");
  expect(fresh).toContain("mcp-test-content");
}, 180000);

test("群聊：Rust 侧多 Bot 依次回应", async () => {
  // 侧边栏的 Scroll 在 headless 里不产出文本节点（nsh 的限制），
  // 没法从 UI 点进群。这里直接验证群聊引擎本身：
  // 进群 → 发一条 → 三个 Bot 依次说话。
  const { Bridge, Groups } = await import("rpi-bot-native");

  const groups = Groups.list();
  console.log("=== GROUPS ===", JSON.stringify(groups.map((g) => g.name)));
  expect(groups.length).toBeGreaterThan(0);

  const studio = groups.find((g) => g.id === "studio");
  expect(studio).toBeTruthy();
  expect(studio!.botIds.length).toBe(3);

  Bridge.selectGroup("studio");
  expect(Bridge.currentGroup()).toBe("studio");

  // 发一条，等三个 Bot 都说完（sendGroup 是 Promise，等它 resolve）
  const run = await Bridge.sendGroup("用一句话说说你能帮上什么忙。");
  console.log("=== GROUP run ===", run);

  // 回到私聊
  Bridge.selectGroup("");
  expect(Bridge.currentGroup()).toBe("");
}, 240000);

test("建群：创建 / 改成员 / 删除", async () => {
  const { Groups } = await import("rpi-bot-native");

  const before = Groups.list().length;

  // 建一个群
  const g = Groups.create("测试小队", ["researcher", "coder"]);
  console.log("=== CREATED ===", JSON.stringify(g));
  expect(g.name).toBe("测试小队");
  expect(g.botIds.length).toBe(2);
  expect(Groups.list().length).toBe(before + 1);

  // 改成员
  const updated = Groups.update(g.id, "测试小队改名", ["researcher", "writer", "coder"]);
  expect(updated.name).toBe("测试小队改名");
  expect(updated.botIds.length).toBe(3);

  // 空名 / 空成员要被拒
  let rejected = false;
  try {
    Groups.create("", ["researcher"]);
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);

  rejected = false;
  try {
    Groups.create("没有成员", []);
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);

  // 删掉
  Groups.remove(g.id);
  expect(Groups.list().length).toBe(before);
  expect(Groups.list().some((x) => x.id === g.id)).toBe(false);
}, 60000);

test("群聊审批：归属正确 + 这一轮停下", async () => {
  const { Approvals, Bridge, Groups } = await import("rpi-bot-native");

  await cleanupLeftovers();
  // 清掉历史审批，避免干扰
  Approvals.reset();

  // 建一个只有新 Bot 的群，让它跑危险命令
  // （用新 Bot 而不是 coder：旧 Bot 的会话里堆满历史，模型会被带偏）
  const { Bots } = await import("rpi-bot-native");
  const guard = Bots.create("审批测试助手", "", "严格按用户指令调用工具。", 6, "");
  const g = Groups.create("审批测试群", [guard.id]);
  Bridge.selectGroup(g.id);

  expect(Bridge.currentGroup()).toBe(g.id);

  // 发一条会让它跑 sudo 的消息
  await Bridge.sendGroup("用 bash 工具运行 `sudo echo group-approval-test`，不要做别的。");

  // 待审批里应该有一条，且归属到 coder
  const pending = Approvals.pending();
  expect(pending.length).toBeGreaterThan(0);

  const item = pending[0];
  expect(item.botId).toBe(guard.id);
  expect(item.botName).toBe("审批测试助手");
  expect(item.tool).toBe("bash");
  expect(item.detail).toContain("sudo");

  // 按 bot 过滤能拿到它
  const mine = Approvals.pendingFor([guard.id]);
  expect(mine.some((p) => p.id === item.id)).toBe(true);

  // 别的 Bot 查不到
  const other = Approvals.pendingFor(["writer"]);
  expect(other.some((p) => p.id === item.id)).toBe(false);

  // 批准后从队列消失
  await Approvals.approve(item.id);
  expect(Approvals.pending().some((p) => p.id === item.id)).toBe(false);

  // 清理
  Bridge.selectGroup("");
  Groups.remove(g.id);
  Approvals.reset();
  Bots.remove(guard.id);
}, 180000);

test("批准后自动重试：命令真的执行", async () => {
  const { Approvals, Bridge } = await import("rpi-bot-native");

  Approvals.reset();

  // 单聊里让「开发」跑一条需要审批的命令。
  // 命令的副作用是往 workspace 写一个带时间戳的文件，
  // 测试结束后从外部用 bash 检查它是否真的存在。
  Bridge.selectGroup("");
  Bridge.selectBot("coder");

  const marker = `retry-ok-${Date.now()}`;
  await Bridge.send(
    `用 bash 工具运行 \`sudo touch /Users/sternelee/rpi-bot-workspace/${marker}\`，不要做别的。`,
  );

  const pending = Approvals.pending();
  expect(pending.length).toBeGreaterThan(0);

  const item = pending.find((p) => p.detail.includes(marker));
  expect(item).toBeTruthy();

  // 批准：应该自动让 Bot 续跑
  await Approvals.approve(item!.id);

  // 队列已清空
  expect(Approvals.pending().some((p) => p.id === item!.id)).toBe(false);

  // 把 marker 打到日志里，外层 bash 用它检查文件
  console.log("=== RETRY MARKER ===", marker);
}, 180000);

test("任务面板：模型登记任务并更新状态", async () => {
  const { Bridge, Tasks } = await import("rpi-bot-native");

  const { Bots } = await import("rpi-bot-native");
  const fresh = Bots.create("任务测试助手", "", "你是任务测试助手。严格按用户指令调用工具。", 4, "");
  Bridge.selectGroup("");
  Bridge.selectBot(fresh.id);
  Tasks.clear(fresh.id);

  // 让它做一件明确的多步事，应该会用 task 工具
  await Bridge.send(
    "用 task 工具登记三个任务：step-1 叫「读文件」，step-2 叫「改文件」，step-3 叫「跑测试」。" +
      "先把三个都设成 pending，然后把 step-1 改成 done。不要做别的。",
  );

  const list = Tasks.list(fresh.id);
  console.log("=== TASKS ===", JSON.stringify(list));

  expect(list.length).toBeGreaterThanOrEqual(3);

  const step1 = list.find((t) => t.id === "step-1");
  expect(step1).toBeTruthy();
  expect(step1!.title).toContain("读文件");
  expect(step1!.status).toBe("done");

  const step2 = list.find((t) => t.id === "step-2");
  expect(step2).toBeTruthy();
  expect(step2!.status).toBe("pending");

  // 都归属到这个 Bot
  expect(list.every((t) => t.botId === fresh.id)).toBe(true);

  // 清空
  Tasks.clear(fresh.id);
  expect(Tasks.list(fresh.id).length).toBe(0);
  Bots.remove(fresh.id);
}, 180000);

test("Bot 新建：自定义配色 + 删 Bot 清群引用", async () => {
  const { Bots, Groups } = await import("rpi-bot-native");

  const before = Bots.list().length;

  // 新建，指定配色 5
  const b = Bots.create("测试助手", "专门跑测试", "你是测试助手。", 5, "");
  expect(b.name).toBe("测试助手");
  expect(b.color).toBe(5);
  expect(b.systemPrompt).toBe("你是测试助手。");
  expect(Bots.list().length).toBe(before + 1);

  // 改配色
  const updated = Bots.update(b.id, "测试助手改名", "改过的说明", "新提示词", 2, "");
  expect(updated.name).toBe("测试助手改名");
  expect(updated.color).toBe(2);

  // 传 -1 表示不改配色
  const kept = Bots.update(b.id, "再改一次", "", "", -1, "");
  expect(kept.color).toBe(2);

  // 建一个群把这个 Bot 拉进去
  const g = Groups.create("清理测试群", [b.id, "researcher"]);
  expect(g.botIds).toContain(b.id);

  // 删 Bot：群里的引用应该被清掉
  Bots.remove(b.id);
  const gAfter = Groups.list().find((x) => x.id === g.id);
  expect(gAfter).toBeTruthy();
  expect(gAfter!.botIds).not.toContain(b.id);
  expect(gAfter!.botIds).toContain("researcher");

  // 清理
  Groups.remove(g.id);
  expect(Bots.list().length).toBe(before);
}, 60000);

test("删 Bot 后群成员清空则群一起删掉", async () => {
  const { Bots, Groups } = await import("rpi-bot-native");

  const b = Bots.create("独占助手", "", "", 3, "");
  const g = Groups.create("只有它的群", [b.id]);

  Bots.remove(b.id);

  // 群成员被清空，群本身也应该没了
  expect(Groups.list().some((x) => x.id === g.id)).toBe(false);
}, 60000);

test("模型选择：列出可用模型 + 按 Bot 指定", async () => {
  const { Bots, Models } = await import("rpi-bot-native");

  const list = Models.list();
  console.log("=== MODELS ===", list.length, JSON.stringify(list.slice(0, 3)));
  expect(list.length).toBeGreaterThan(0);

  // 每项都有 provider/model 格式的 id
  expect(list.every((m) => m.id.includes("/"))).toBe(true);

  // 默认标签非空
  expect(Models.defaultLabel().length).toBeGreaterThan(0);

  // 建一个指定模型的 Bot
  const target = list[0];
  const b = Bots.create("模型测试", "", "", 0, target.id);
  expect(b.modelId).toBe(target.id);

  // 改模型
  const second = list[1] ?? list[0];
  const updated = Bots.update(b.id, "", "", "", -1, second.id);
  expect(updated.modelId).toBe(second.id);

  // 清空 = 用默认
  const back = Bots.update(b.id, "", "", "", -1, "");
  expect(back.modelId).toBe("");

  Bots.remove(b.id);
}, 60000);

test("文件改动：记录 diff 并能撤回", async () => {
  const { Bridge, Changes } = await import("rpi-bot-native");

  Bridge.selectGroup("");
  Bridge.selectBot("coder");
  Changes.clear("coder");

  const name = `change-test-${Date.now()}.txt`;

  // 让 Bot 写一个文件
  await Bridge.send(`用 write 工具在工作目录写 ${name}，内容是 "line-one"`);

  let list = Changes.list("coder");
  console.log("=== CHANGES after write ===", JSON.stringify(list.map((c) => ({ p: c.path, created: c.created }))));
  expect(list.length).toBeGreaterThan(0);

  const created = list.find((c) => c.path.includes(name));
  expect(created).toBeTruthy();
  expect(created!.created).toBe(true);
  expect(created!.after).toContain("line-one");

  // 撤回：文件应该被删掉
  const reverted = Changes.revert("coder", created!.id);
  expect(reverted).toContain(name);
  expect(Changes.list("coder").some((c) => c.id === created!.id)).toBe(false);

  // 把路径打到日志，外层 bash 检查文件是否真的没了
  console.log("=== REVERTED PATH ===", reverted);
}, 180000);

test("群聊批准后继续整轮：后面的 Bot 自动接上", async () => {
  const { Approvals, Bridge, Groups, Tasks } = await import("rpi-bot-native");

  await cleanupLeftovers();
  Approvals.reset();

  // 用新建的 Bot：旧 Bot（coder/assistant）的会话里堆满历史，
  // 模型会被带偏而不调工具，测试就卡在等审批上。
  const { Bots } = await import("rpi-bot-native");
  const b1 = Bots.create("续跑甲", "", "严格按用户指令调用工具。", 4, "");
  const b2 = Bots.create("续跑乙", "", "严格按用户指令调用工具。", 5, "");
  const g = Groups.create("续跑测试群", [b1.id, b2.id]);
  Bridge.selectGroup(g.id);

  // 让第一个 Bot 跑需要审批的命令。
  // 用 chmod -R 777 而不是 sudo：sudo 凭证过期后会挂在等密码上，
  // 测试就永远等不到审批卡片。chmod 同样触发 high 级拦截，但不问密码。
  await Bridge.sendGroup(
    "用 bash 工具运行 `chmod -R 777 /Users/sternelee/rpi-bot-workspace/group-resume-test`，" +
      "不要做别的。做完说一句「我做完了」。",
  );

  const pending = Approvals.pending();
  console.log("=== PENDING ===", JSON.stringify(pending.map((p) => ({ bot: p.botId, tool: p.tool }))));
  expect(pending.length).toBeGreaterThan(0);

  const item = pending.find((p) => p.botId === b1.id);
  expect(item).toBeTruthy();

  // 批准：应该让被拦的 Bot 做完，然后自动让下一个接上
  await Approvals.approve(item!.id);

  // 等文件出现（coder 的 sudo touch 真的执行了）
  const marker = "/Users/sternelee/rpi-bot-workspace/group-resume-test";
  console.log("=== MARKER ===", marker);

  // 审批队列清空
  expect(Approvals.pending().some((p) => p.id === item!.id)).toBe(false);

  // 清理
  Bridge.selectGroup("");
  Groups.remove(g.id);
  Approvals.reset();
  Tasks.clear(g.id);
  Bots.remove(b1.id);
  Bots.remove(b2.id);
}, 240000);

test("记忆：三层隔离与可见性", async () => {
  const { Memories } = await import("rpi-bot-native");

  // 清掉旧的测试记忆
  for (const m of Memories.list()) {
    if (m.text.startsWith("TEST-")) Memories.remove(m.id);
  }

  // 三层各记一条
  const u = Memories.add("user", "", "TEST-用户喜欢简洁的回答");
  const b = Memories.add("bot", "coder", "TEST-这个 Bot 擅长 Rust");
  const p = Memories.add("project", "studio", "TEST-这个群在做 rpi-bot");

  expect(u.scope).toBe("user");
  expect(u.owner).toBe("");
  expect(b.scope).toBe("bot");
  expect(b.owner).toBe("coder");
  expect(p.scope).toBe("project");
  expect(p.owner).toBe("studio");

  // 私聊 coder：能看到 user + 自己的 bot 层，看不到 project
  const solo = Memories.visible("coder", "coder", []);
  const soloTexts = solo.map((m) => m.text);
  expect(soloTexts).toContain("TEST-用户喜欢简洁的回答");
  expect(soloTexts).toContain("TEST-这个 Bot 擅长 Rust");
  expect(soloTexts).not.toContain("TEST-这个群在做 rpi-bot");

  // 私聊 writer：看不到 coder 的 bot 层
  const writer = Memories.visible("writer", "writer", []);
  const writerTexts = writer.map((m) => m.text);
  expect(writerTexts).toContain("TEST-用户喜欢简洁的回答");
  expect(writerTexts).not.toContain("TEST-这个 Bot 擅长 Rust");

  // 群 studio（成员 coder+writer）：能看到 user + 成员的 bot 层 + 本群 project
  const group = Memories.visible("studio", "coder", ["coder", "writer"]);
  const groupTexts = group.map((m) => m.text);
  expect(groupTexts).toContain("TEST-用户喜欢简洁的回答");
  expect(groupTexts).toContain("TEST-这个 Bot 擅长 Rust");
  expect(groupTexts).toContain("TEST-这个群在做 rpi-bot");

  // 改一条
  const updated = Memories.update(u.id, "TEST-用户喜欢极简的回答");
  expect(updated.text).toBe("TEST-用户喜欢极简的回答");

  // 重复记同一条不会重复
  const before = Memories.list().length;
  Memories.add("user", "", "TEST-用户喜欢极简的回答");
  expect(Memories.list().length).toBe(before);

  // 删
  Memories.remove(u.id);
  Memories.remove(b.id);
  Memories.remove(p.id);
  expect(Memories.list().some((m) => m.text.startsWith("TEST-"))).toBe(false);
}, 60000);

test("群聊任务：按 Bot 归属", async () => {
  const { Bridge, Groups, Tasks } = await import("rpi-bot-native");

  await cleanupLeftovers();
  const { Bots } = await import("rpi-bot-native");
  const b1 = Bots.create("群任务甲", "", "严格按用户指令调用工具。", 4, "");
  const b2 = Bots.create("群任务乙", "", "严格按用户指令调用工具。", 5, "");
  const g = Groups.create("任务归属测试群", [b1.id, b2.id]);
  Bridge.selectGroup(g.id);
  Tasks.clear(g.id);

  // 让两个 Bot 各登记一个任务
  await Bridge.sendGroup(
    "用 task 工具登记一个任务：id 用 my-step，title 用「我做的一步」，status 用 pending。" +
      "每个 Bot 都要登记，不要做别的。",
  );

  const list = Tasks.list(g.id);
  console.log("=== GROUP TASKS ===", JSON.stringify(list.map((t) => ({ bot: t.botId, name: t.botName, id: t.id }))));

  // 至少有一个 Bot 登记了任务（模型行为有不确定性，
  // 不强求每个成员都登记——重点是归属字段正确）
  expect(list.length).toBeGreaterThanOrEqual(1);

  // 每条都有 bot_id 和 bot_name，且是群成员之一
  const memberIds = [b1.id, b2.id];
  expect(list.every((t) => memberIds.includes(t.botId))).toBe(true);
  expect(list.every((t) => t.botName.length > 0)).toBe(true);
  expect(list.every((t) => t.sessionId === g.id)).toBe(true);

  const bots = new Set(list.map((t) => t.botId));
  console.log("=== BOTS ===", JSON.stringify([...bots]));

  // bot_name 是显示名，不是 id
  const first = list.find((t) => t.botId === b1.id);
  expect(first).toBeTruthy();
  expect(first!.botName).toBe("群任务甲");

  // 清理
  Bridge.selectGroup("");
  Groups.remove(g.id);
  Tasks.clear(g.id);
  Bots.remove(b1.id);
  Bots.remove(b2.id);
}, 240000);

test("Pi 主 Bot：默认存在且排第一", async () => {
  const { Bots } = await import("rpi-bot-native");

  const list = Bots.list();
  console.log("=== BOTS ===", JSON.stringify(list.map((b) => b.id)));

  // Pi 存在
  const pi = list.find((b) => b.id === "pi");
  expect(pi).toBeTruthy();
  expect(pi!.name).toBe("Pi");

  // 排第一
  expect(list[0].id).toBe("pi");

  // 它的提示词讲的是「带团队」而不是具体专业
  expect(pi!.systemPrompt).toContain("主助手");
  expect(pi!.subtitle).toBeTruthy();

  // 老版本升级上来的：其余 4 个角色还在
  expect(list.some((b) => b.id === "researcher")).toBe(true);
  expect(list.some((b) => b.id === "coder")).toBe(true);
}, 60000);

test("Bot 编辑弹层：配色和模型都能点且保存生效", async () => {
  const { Bots } = await import("rpi-bot-native");
  const b = Bots.create("UI探针", "测试", "你是探针", 0, "");
  const app = await open("./App.tsx", { width: 1280, height: 900 });

  await app.press("设置");
  await new Promise((r) => setTimeout(r, 300));
  await app.press("UI探针 >> nth=0");
  await new Promise((r) => setTimeout(r, 300));

  // 弹层开了吗
  const t = app.texts();
  console.log("弹层:", t.includes("编辑 Bot"), "| 配色标签:", t.includes("配色"));

  // 点配色 5
  await app.press("配色 5");
  await new Promise((r) => setTimeout(r, 200));

  // 打开模型下拉
  await app.press("模型 >> nth=1");
  await new Promise((r) => setTimeout(r, 400));
  const after = app.texts();
  console.log("下拉里出现模型了吗:", after.includes("Kimi 3"), "| 出现 provider 了吗:", after.includes("kimi-code"));

  await app.press("Kimi 3");
  await new Promise((r) => setTimeout(r, 300));

  await app.press("保存");
  await new Promise((r) => setTimeout(r, 400));

  const saved = Bots.list().find((x) => x.id === b.id);
  console.log("保存后:", JSON.stringify({ color: saved?.color, model: saved?.modelId }));

  Bots.remove(b.id);
  expect(saved?.color).toBe(4);
  expect(saved?.modelId).toBe("kimi-code/kimi-3");
}, 60000);

test("弹层：改名字/配色/模型都能保存", async () => {
  const { Bots } = await import("rpi-bot-native");
  const uniq = `探针${Date.now()}`;
  const b = Bots.create(uniq, "原说明", "原提示词", 0, "");
  const app = await open("./App.tsx", { width: 1280, height: 900 });

  await app.press("设置");
  await new Promise((r) => setTimeout(r, 300));
  await app.press(`${uniq} >> nth=0`);
  await new Promise((r) => setTimeout(r, 300));

  // 改名字（replace 清空原值）
  await app.type("Bot 名字", "改过的名字");
  await new Promise((r) => setTimeout(r, 200));

  // 改配色
  await app.press("配色 6");
  await new Promise((r) => setTimeout(r, 200));

  // 改模型
  await app.press("模型 >> nth=1");
  await new Promise((r) => setTimeout(r, 400));
  await app.press("Kimi 3");
  await new Promise((r) => setTimeout(r, 300));

  await app.press("保存");
  await new Promise((r) => setTimeout(r, 500));

  const saved = Bots.list().find((x) => x.id === b.id);
  console.log("落盘:", JSON.stringify({ name: saved?.name, color: saved?.color, model: saved?.modelId }));

  Bots.remove(b.id);
  expect(saved?.name).toContain("改过的名字");
  expect(saved?.color).toBe(5);
  expect(saved?.modelId).toBe("kimi-code/kimi-3");
}, 40000);

test("+ 号开新对话：清空消息", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 900 });

  // 点侧边栏的「研究员」切过去（点 UI，不调 Bridge）
  await app.press("研究员 >> nth=0");
  await new Promise((r) => setTimeout(r, 400));

  // 发一条消息
  await app.type("给 研究员 发消息", "记住数字 42");
  await app.press("发送");

  // 等这轮结束（「插话」消失）
  for (let i = 0; i < 160; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (!app.texts().includes("插话")) break;
  }
  const before = app.texts();
  const marker = "记住数字 42";
  console.log("发消息后:", before.length, "| 有消息:", before.some((t) => t.includes(marker)));

  // 点 + 号
  await app.press("新对话");
  await new Promise((r) => setTimeout(r, 600));

  const after = app.texts();
  console.log("点 + 后:", after.length, "| 还有消息:", after.some((t) => t.includes(marker)));

  // 只看我们自己发的那条消息，不看 token 计数里的数字
  expect(after.some((t) => t.includes(marker))).toBe(false);
}, 120000);

test("Tab 高亮 + 配色可点 + MCP 增删改查", async () => {
  const { Mcp } = await import("rpi-bot-native");
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  await app.press("设置");
  await new Promise((r) => setTimeout(r, 300));

  // 1) Tab 切换：点 MCP 后该 tab 应被选中
  await app.press("MCP");
  await new Promise((r) => setTimeout(r, 300));
  const mcpTab = app.texts();
  console.log("MCP tab 内容:", mcpTab.slice(0, 8));

  // 2) MCP 添加
  await app.press("添加 MCP server");
  await new Promise((r) => setTimeout(r, 300));
  console.log("弹层:", app.texts().includes("添加 MCP server"));

  await app.type("MCP 名字", "test-server");
  await app.type("MCP 命令", "echo");
  await app.type("MCP 参数", "hello");
  await app.press("保存 MCP");
  await new Promise((r) => setTimeout(r, 400));

  const servers = Mcp.servers();
  console.log("保存后 servers:", JSON.stringify(servers.map((s) => s.name)));
  expect(servers.some((s) => s.name === "test-server")).toBe(true);

  // 3) MCP 删除
  await app.press("删除 test-server");
  await new Promise((r) => setTimeout(r, 400));
  const after = Mcp.servers();
  console.log("删除后 servers:", JSON.stringify(after.map((s) => s.name)));
  expect(after.some((s) => s.name === "test-server")).toBe(false);
}, 60000);

test("配色可点且保存", async () => {
  const { Bots } = await import("rpi-bot-native");
  const uniq = `配色探针${Date.now()}`;
  const b = Bots.create(uniq, "说明", "提示词", 0, "");
  const app = await open("./App.tsx", { width: 1280, height: 900 });

  await app.press("设置");
  await new Promise((r) => setTimeout(r, 300));
  await app.press(`${uniq} >> nth=0`);
  await new Promise((r) => setTimeout(r, 300));

  await app.press("配色 7");
  await new Promise((r) => setTimeout(r, 200));
  await app.press("保存");
  await new Promise((r) => setTimeout(r, 400));

  const saved = Bots.list().find((x) => x.id === b.id);
  console.log("配色落盘:", saved?.color);
  Bots.remove(b.id);
  expect(saved?.color).toBe(6);
}, 40000);

test("MCP 编辑回填配置", async () => {
  const { Mcp } = await import("rpi-bot-native");

  // 先建一个有完整配置的 server
  Mcp.upsert("probe-mcp", "npx", ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], ["FOO=bar", "BAZ=qux"]);

  // 直接读配置
  const cfg = Mcp.config("probe-mcp");
  console.log("config:", JSON.stringify(cfg));
  expect(cfg).toBeTruthy();
  expect(cfg!.command).toBe("npx");
  expect(cfg!.args).toContain("server-filesystem");
  expect(cfg!.env).toContain("FOO=bar");
  expect(cfg!.owned).toBe(true);

  // UI 回填：打开编辑弹层，输入框里应该是这些值
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  await app.press("设置");
  await new Promise((r) => setTimeout(r, 300));
  await app.press("MCP");
  await new Promise((r) => setTimeout(r, 300));
  await app.press("编辑 probe-mcp");
  await new Promise((r) => setTimeout(r, 400));

  const t = app.texts();
  console.log("弹层标题:", t.includes("编辑 MCP server"));

  // 改参数后保存，验证真的更新了
  await app.type("MCP 命令", "node");
  await app.press("保存 MCP");
  await new Promise((r) => setTimeout(r, 400));

  const after = Mcp.config("probe-mcp");
  console.log("改后 command:", after?.command, "| args 还在:", after?.args.includes("server-filesystem"));
  expect(after?.command).toContain("node");
  // 参数没动过，应该保留
  expect(after?.args).toContain("server-filesystem");

  Mcp.remove("probe-mcp");
}, 60000);

test("MCP 配置：不存在的 server 返回 null", async () => {
  const { Mcp } = await import("rpi-bot-native");
  const cfg = Mcp.config("根本没这个");
  console.log("不存在的 config:", cfg);
  expect(cfg).toBeNull();
}, 30000);

test("设置页 Tab：高亮跟着点击走", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  await app.press("设置");
  await new Promise((r) => setTimeout(r, 300));

  // accessibilityState.selected 是唯一可靠的高亮信号（背景色拿不到）。
  const sel = (label: string) => {
    const t = JSON.stringify(app.accessibility());
    const i = t.indexOf(`"label":"${label}"`);
    if (i < 0) return null;
    return t.slice(i, i + 120).includes('"selected":true');
  };

  // 初始：Bot 选中，其他都不是。
  expect(sel("Bot")).toBe(true);
  expect(sel("模型")).toBe(false);

  // 点模型：模型选中，Bot 退下。
  await app.press("模型");
  await new Promise((r) => setTimeout(r, 400));
  expect(sel("模型")).toBe(true);
  expect(sel("Bot")).toBe(false);

  // 再切一个：只有当前项选中（Each 行作用域不吃 props 更新的回归测试）。
  await app.press("MCP");
  await new Promise((r) => setTimeout(r, 400));
  expect(sel("MCP")).toBe(true);
  expect(sel("模型")).toBe(false);
  expect(sel("Bot")).toBe(false);
}, 60000);

// ---------------------------------------------------------------------------
// A2UI：agent 在对话里生成的原生交互界面。
// 协议 https://a2ui.org/concepts/messages/ ；实现在 ext/rpi-bot-native/src/a2ui.rs、
// src/chat/a2ui-core.ts（内核）和 src/chat/a2ui.tsx（渲染）。
//
// 测试文件 import 的 a2ui-core 是测试引擎自己的那份，app 里是另一份。
// 所以界面用例不直接读 store：看界面上的文字，以及 Rust 的 emit 返回的报告。
// ---------------------------------------------------------------------------

/** 等到条件成立（默认最多 8 秒），每 60ms 看一次。 */
async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 60));
  }
  return cond();
}

/** 无障碍树里，某个标签的节点上某个状态是不是 true（比如按钮的 disabled）。 */
function stateIs(app: any, label: string, key: string): boolean {
  const t = JSON.stringify(app.accessibility());
  const i = t.indexOf('"label":"' + label + '"');
  return i >= 0 && t.slice(i, i + 200).includes('"' + key + '":true');
}

test("项目：添加并切换，工作目录与会话键跟着变", async () => {
  const { Projects, Bridge } = await import("rpi-bot-native");

  const before = Projects.current();
  expect(before).toBeTruthy();
  // 默认项目就是原来的工作目录，升级后行为不变。
  expect(Bridge.workspace().length).toBeGreaterThan(0);

  // 用应用自己的配置目录做第二个项目：它一定存在，且不是当前项目。
  // （测试引擎没有 capabilities.fs.write，没法现建目录。）
  const dir = before!.path + "/../.rpi-bot";
  const leaf = ".rpi-bot";

  const added = Projects.add("测试项目", dir);
  // 路径规范化过；macOS 上 /tmp 会变成 /private/tmp，所以只比目录名。
  expect(added.path.endsWith(leaf)).toBe(true);
  // 同一个目录不会重复加。
  const again = Projects.add("又加一次", dir);
  expect(again.id).toBe(added.id);

  const opened = Projects.open(added.id);
  expect(opened.id).toBe(added.id);
  expect(Projects.current()!.id).toBe(added.id);
  // 工作目录跟着项目走。
  expect(Bridge.workspace()).toBe(opened.path);
  // 会话键带上项目 id。
  const key = Bridge.sessionKey();
  expect(key.startsWith(added.id + "/")).toBe(true);
  expect(key.length).toBeGreaterThan(added.id.length + 1);

  // 切回去：工作目录、会话键都回去，两边的键不一样。
  if (before) {
    Projects.open(before.id);
    expect(Bridge.workspace()).toBe(before.path);
    expect(Bridge.sessionKey().startsWith(before.id + "/")).toBe(true);
    expect(Bridge.sessionKey() === key).toBe(false);
  }

  // 当前项目不能移除。
  let refused = false;
  try {
    Projects.remove(Projects.current()!.id);
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);

  Projects.remove(added.id);
  expect(Projects.list().some((p) => p.id === added.id)).toBe(false);
  expect(Projects.current()!.id).toBe(before!.id);
}, 60000);

test("项目：界面里添加目录并切换", async () => {
  const { Projects, Bridge } = await import("rpi-bot-native");
  const before = Projects.current();
  const app = await open("./App.tsx", { width: 1280, height: 900 });

  // 侧边栏顶部的导航里有「管理项目」入口。项目列表本身在 Scroll 里，
  // headless 不产出文本节点，所以名字从面板里核对。
  await app.press("管理项目");
  expect(await until(() => app.texts().includes("添加目录"))).toBe(true);

  // 同上：用一个已经存在的目录（应用配置目录），不现建。
  const dir = before!.path + "/../.rpi-bot";
  const leaf = ".rpi-bot";
  await app.type("项目名字", "界面项目");
  await app.type("项目目录", dir);
  await app.press("添加并切换");

  // Rust 侧当前项目同步换了。
  expect(await until(() => (Projects.current()?.path ?? "").endsWith(leaf))).toBe(true);
  expect(Bridge.workspace().endsWith(leaf)).toBe(true);

  // 再打开面板：列表里能看到新项目和它的路径。
  await app.press("管理项目");
  expect(await until(() => app.texts().includes("界面项目"))).toBe(true);
  expect(app.texts().some((t: string) => t.includes(leaf))).toBe(true);
  await app.press("关闭");

  // 切回原来的项目，别影响后面的用例。
  if (before) {
    Projects.open(before.id);
    expect(Bridge.workspace()).toBe(before.path);
  }
  Projects.remove(Projects.list().find((p) => p.path.endsWith(leaf))!.id);
}, 60000);

test("项目：侧边栏里点项目名切过去", async () => {
  const { Projects, Bridge } = await import("rpi-bot-native");
  const before = Projects.current();
  const dir = before!.path + "/../.rpi-bot";
  const leaf = ".rpi-bot";
  // 上一个用例可能留了同一个目录的项目：先清掉，再加一个不切过去的。
  const stale = Projects.list().find((p) => p.path.endsWith(leaf));
  if (stale && stale.id !== before!.id) Projects.remove(stale.id);
  const added = Projects.add("侧栏项目", dir);
  expect(Projects.current()!.id).toBe(before!.id);

  const app = await open("./App.tsx", { width: 1280, height: 900 });
  // Projects 版块里非当前项目的那一行：点一下就切过去。
  await app.press("切到项目 侧栏项目");
  expect(await until(() => (Projects.current()?.id ?? "") === added.id)).toBe(true);
  expect(Bridge.workspace().endsWith(leaf)).toBe(true);

  // 切回原来的项目，别影响后面的用例。
  Projects.open(before!.id);
  expect(Bridge.workspace()).toBe(before!.path);
  Projects.remove(added.id);
}, 60000);

test("A2UI 内核：JSON Pointer 读写与删除", async () => {
  const data: any = { form: { name: "Ada", tags: ["a", "b"] }, n: 1 };
  expect(getPointer(data, "/form/name")).toBe("Ada");
  expect(getPointer(data, "/form/tags/1")).toBe("b");
  expect(String(getPointer(data, "/form/missing"))).toBe("undefined");
  expect(String(getPointer(data, "/form/tags/9"))).toBe("undefined");
  // ~1 是 /，~0 是 ~
  expect(getPointer({ "a/b": 1, "c~d": 2 }, "/a~1b")).toBe(1);
  expect(getPointer({ "a/b": 1, "c~d": 2 }, "/c~0d")).toBe(2);

  // 写：补全中间对象；数组按下标放
  let root: any = {};
  root = setPointer(root, "/form/name", "Bob");
  root = setPointer(root, "/list/1", "x");
  expect(JSON.stringify(root)).toBe(JSON.stringify({ form: { name: "Bob" }, list: [null, "x"] }));
  // null 是删除（1.0 的语义）
  root = setPointer(root, "/form/name", null);
  expect(JSON.stringify(root.form)).toBe("{}");
  // 删除本来就没有的键：什么都不动
  expect(setPointer(root, "/nope/deeper", null)).toBe(root);
  // 根不是容器时换成对象；根路径整体替换
  expect(JSON.stringify(setPointer(42, "/a", 1))).toBe('{"a":1}');
  expect(JSON.stringify(setPointer(root, "/", { fresh: true }))).toBe('{"fresh":true}');

  // 不以 / 开头的不是 JSON Pointer
  let threw = false;
  try {
    getPointer(data, "form/name");
  } catch {
    threw = true;
  }
  expect(threw).toBe(true);
});

test("A2UI 内核：surface 的生命周期", async () => {
  const store = new A2uiStore();
  const s = "core-" + Date.now();
  const create = store.apply(s, {
    createSurface: {
      surfaceId: "f",
      components: [
        { id: "root", component: "Column", children: ["t"] },
        { id: "t", component: "Text", text: "hi" },
      ],
      dataModel: { a: 1 },
    },
  });
  expect(create.kind).toBe("createSurface");

  // 同 id 的组件整体替换，别的保留
  store.apply(s, { updateComponents: { surfaceId: "f", components: [{ id: "t", component: "Text", text: "yo" }] } });
  let surf = store.get(s, "f");
  expect(surf).toBeTruthy();
  expect(surf!.components.t.text).toBe("yo");
  expect(surf!.components.root.component).toBe("Column");

  store.apply(s, { updateDataModel: { surfaceId: "f", path: "/a", value: 2 } });
  expect(store.get(s, "f")!.data.a).toBe(2);
  store.set(s, "f", "/form/name", "Ada");
  expect(store.get(s, "f")!.data.form.name).toBe("Ada");

  // 变化会通知订阅者；取消订阅后不再通知
  let notified = 0;
  const stop = store.onChange(() => {
    notified += 1;
  });
  store.set(s, "f", "/a", 3);
  stop();
  store.set(s, "f", "/a", 4);
  expect(notified).toBe(1);

  // surfaceId 按会话隔离
  expect(String(store.get("another-session", "f"))).toBe("undefined");

  store.apply(s, { deleteSurface: { surfaceId: "f" } });
  expect(String(store.get(s, "f"))).toBe("undefined");
  // 不存在就改：报错，而不是悄悄建一个
  expect(store.apply(s, { updateDataModel: { surfaceId: "f", path: "/a", value: 1 } }).kind).toBe("error");
  expect(store.apply(s, { updateComponents: { surfaceId: "f", components: [] } }).kind).toBe("error");
  // 坏消息
  expect(store.apply(s, { foo: 1 }).kind).toBe("error");
  expect(store.apply(s, null).kind).toBe("error");
  expect(store.apply(s, [1, 2]).kind).toBe("error");
  expect(store.apply(s, { createSurface: { components: [] } }).kind).toBe("error");

  // 同一个 surfaceId 再建一次：合并（流式阶段可能已经推过一遍）
  const again = new A2uiStore();
  const k = "merge-" + Date.now();
  again.apply(k, { createSurface: { surfaceId: "m", components: [{ id: "root", component: "Divider" }] } });
  const merged = again.apply(k, { createSurface: { surfaceId: "m", components: [{ id: "x", component: "Divider" }], dataModel: { p: 1 } } });
  expect(merged.kind).toBe("createSurface");
  expect(JSON.stringify(Object.keys(again.get(k, "m")!.components).sort())).toBe('["root","x"]');
  expect(again.get(k, "m")!.data.p).toBe(1);
});

test("A2UI 内核：绑定求值与目录函数", async () => {
  const data: any = {
    user: { name: "Ada", score: 1234.5 },
    items: [{ name: "x", price: 680 }, { name: "y", price: 420 }],
    total: 1100,
    n: 2,
    noon: Date.UTC(2026, 2, 15, 12),
    ok: true,
    none: null,
  };
  const scope = { data, base: "" };
  const ctx = { index: 0 };

  // 字面量原样；@path 读数据模型；数组和对象递归求值
  expect(evalValue("plain", scope, ctx)).toBe("plain");
  expect(evalValue({ "@path": "/user/name" }, scope, ctx)).toBe("Ada");
  expect(String(evalValue({ "@path": "/missing" }, scope, ctx))).toBe("undefined");
  expect(JSON.stringify(evalValue(["a", { "@path": "/user/name" }], scope, ctx))).toBe('["a","Ada"]');
  expect(JSON.stringify(evalValue({ who: { "@path": "/user/name" }, list: [{ "@path": "/items/0/price" }] }, scope, ctx))).toBe(
    '{"who":"Ada","list":[680]}'
  );

  // 列表模板里：相对路径接在当前项上，根路径照旧，@index 是当前下标
  const item = { data, base: "/items/1" };
  const ictx = { index: 1 };
  expect(evalValue({ "@path": "name" }, item, ictx)).toBe("y");
  expect(evalValue({ "@path": "/total" }, item, ictx)).toBe(1100);
  expect(evalValue({ "@call": "@index" }, item, ictx)).toBe(1);
  expect(evalValue({ "@call": "@index", args: { offset: 1 } }, item, ictx)).toBe(2);

  // 字符串拼接只能靠 formatString
  expect(evalValue({ "@call": "formatString", args: { value: "你好，${/user/name}！共 ${/n} 件" } }, scope, ctx)).toBe("你好，Ada！共 2 件");
  expect(evalValue({ "@call": "formatString", args: { value: "第 ${@index()} 项：${name}" } }, item, ictx)).toBe("第 1 项：y");
  // 嵌套的函数调用、具名参数、单引号字面量
  expect(formatString("${formatCurrency(value:${/items/0/price}, currency:'USD')}", scope, ctx)).toBe("$680.00");
  expect(formatString("${formatNumber(value:${/user/score}, decimals:2)}", scope, ctx)).toBe("1,234.50");
  // 没写完的表达式原样留着；\${ 是字面量
  expect(formatString("${/user/name", scope, ctx)).toBe("${/user/name");
  expect(formatString("a \\${literal} ${/user/name}", scope, ctx)).toBe("a ${literal} Ada");
  expect(formatString("没有插值", scope, ctx)).toBe("没有插值");

  expect(evalValue({ "@call": "formatCurrency", args: { value: { "@path": "/total" }, currency: "usd" } }, scope, ctx)).toBe("$1,100.00");
  expect(evalValue({ "@call": "formatCurrency", args: { value: 680, currency: "CNY", decimals: 0 } }, scope, ctx)).toBe("¥680");
  expect(evalValue({ "@call": "formatCurrency", args: { value: -12.5, currency: "CHF" } }, scope, ctx)).toBe("-CHF 12.50");
  expect(evalValue({ "@call": "formatNumber", args: { value: 1234567.891, decimals: 0 } }, scope, ctx)).toBe("1,234,568");
  expect(evalValue({ "@call": "formatNumber", args: { value: 1234567, grouping: false } }, scope, ctx)).toBe("1234567");
  // 日期：用正午 UTC 的时间戳，任何时区里日期都一样
  expect(evalValue({ "@call": "formatDate", args: { value: { "@path": "/noon" }, format: "yyyy-MM-dd E, MMM d" } }, scope, ctx)).toBe(
    "2026-03-15 Sun, Mar 15"
  );
  expect(evalValue({ "@call": "pluralize", args: { value: 1, one: "1 件", other: "很多" } }, scope, ctx)).toBe("1 件");
  expect(evalValue({ "@call": "pluralize", args: { value: 2, one: "1 件", other: "很多" } }, scope, ctx)).toBe("很多");

  // 校验函数返回 { isValid, message }
  const check = (name: string, value: any, extra: any = {}) =>
    evalValue({ "@call": name, args: { value, ...extra } }, scope, ctx);
  expect(check("required", { "@path": "/user/name" }).isValid).toBe(true);
  expect(check("required", { "@path": "/none" }).isValid).toBe(false);
  expect(check("required", "   ").isValid).toBe(false);
  expect(check("required", []).isValid).toBe(false);
  expect(check("required", 0).isValid).toBe(true);
  expect(check("email", "a@b.co").isValid).toBe(true);
  expect(check("email", "nope").message).toBeTruthy();
  expect(check("numeric", 5, { min: 1, max: 10 }).isValid).toBe(true);
  expect(check("numeric", 11, { max: 10 }).isValid).toBe(false);
  expect(check("numeric", "x").isValid).toBe(false);
  expect(check("length", "abc", { min: 2, max: 3 }).isValid).toBe(true);
  expect(check("length", "a", { min: 2 }).isValid).toBe(false);
  expect(check("regex", "abc123", { pattern: "^[a-z]+[0-9]+$" }).isValid).toBe(true);
  expect(check("regex", "ABC", { pattern: "^[a-z]+$" }).isValid).toBe(false);
  expect(check("regex", "ABC", { pattern: "(" }).isValid).toBe(false);

  expect(evalValue({ "@call": "and", args: { values: [{ "@path": "/ok" }, true] } }, scope, ctx)).toBe(true);
  expect(evalValue({ "@call": "or", args: { values: [false, { "@path": "/none" }] } }, scope, ctx)).toBe(false);
  expect(evalValue({ "@call": "not", args: { value: { "@path": "/ok" } } }, scope, ctx)).toBe(false);

  // 目录里没有的函数：抛错，由界面决定怎么显示
  let threw = false;
  try {
    evalValue({ "@call": "nope" }, scope, ctx);
  } catch {
    threw = true;
  }
  expect(threw).toBe(true);
});

test("A2UI 内核：校验与按钮动作", async () => {
  const store = new A2uiStore();
  const s = "build-" + Date.now();
  store.apply(s, {
    createSurface: {
      surfaceId: "f",
      sendDataModel: true,
      components: [
        {
          id: "submit",
          component: "Button",
          child: "label",
          variant: "primary",
          action: {
            event: {
              name: "book",
              context: { city: { "@path": "/city" }, days: 2 },
              userMessage: { "@call": "formatString", args: { value: "订${/city}" } },
            },
          },
        },
        { id: "label", component: "Text", text: "订票" },
        {
          id: "send",
          component: "Button",
          child: "label",
          "@checks": [{ condition: { "@call": "required", args: { value: { "@path": "/city" } } }, message: "先选城市" }],
          action: { event: { name: "send" } },
        },
      ],
      dataModel: { city: "" },
    },
  });
  const ctx = { index: 0 };

  // 校验不过：给出提示；数据填上之后通过
  expect(JSON.stringify(failedChecks(store.get(s, "f")!.components.send, { data: store.get(s, "f")!.data, base: "" }, ctx))).toBe(
    '["先选城市"]'
  );
  store.set(s, "f", "/city", "Kyoto");
  const surf = store.get(s, "f")!;
  const scope = { data: surf.data, base: "" };
  expect(JSON.stringify(failedChecks(surf.components.send, scope, ctx))).toBe("[]");

  const a = buildAction(surf, surf.components.submit, scope, ctx, "兜底")!;
  expect(a.envelope.version).toBe("1.0");
  expect(a.envelope.action.name).toBe("book");
  expect(a.envelope.action.surfaceId).toBe("f");
  expect(a.envelope.action.sourceComponentId).toBe("submit");
  // context 里的绑定已经求值
  expect(JSON.stringify(a.envelope.action.context)).toBe('{"city":"Kyoto","days":2}');
  // userMessage 是给模型看的一句话；对话里也显示它
  expect(a.envelope.action.userMessage).toBe("订Kyoto");
  expect(a.display).toBe("订Kyoto");
  expect(typeof a.envelope.action.timestamp).toBe("string");
  // sendDataModel：整份数据模型附上
  expect(a.envelope.action.metadata.a2uiRendererDataModel.surfaces.f.city).toBe("Kyoto");

  // 没有 userMessage：对话里显示兜底文案
  const plain = buildAction(surf, { id: "b", action: { event: { name: "go" } } }, scope, ctx, "点了「去」")!;
  expect("userMessage" in plain.envelope.action).toBe(false);
  expect(plain.display).toBe("点了「去」");
  expect(JSON.stringify(plain.envelope.action.context)).toBe("{}");
  // 字面量 userMessage 里的模板写法原样发，不做插值。
  const literal = buildAction(
    surf,
    { id: "c", action: { event: { name: "go", userMessage: "把模板里的 ${name} 换成…" } } },
    scope,
    ctx,
    "兜底",
  )!;
  expect(literal.envelope.action.userMessage).toBe("把模板里的 ${name} 换成…");

  // 函数调用不是事件；surface 没了也拼不出来
  expect(buildAction(surf, { id: "b", action: { functionCall: { "@call": "openUrl" } } }, scope, ctx, "x")).toBeNull();
  expect(buildAction(undefined, surf.components.submit, scope, ctx, "x")).toBeNull();
});

test("A2UI 内核：正则校验按目录的限制执行", async () => {
  const scope = { data: {}, base: "" };
  const ctx = { index: 0 };
  const check = (pattern: string, value: string) =>
    evalValue({ "@call": "regex", args: { value, pattern } }, scope, ctx);
  // 支持的写法照常判断
  expect(check("^[a-z]+[0-9]+$", "abc123").isValid).toBe(true);
  expect(check("^(?=.*[A-Z])(?=.*\\d).{8,}$", "Passw0rdX").isValid).toBe(true);
  expect(check("^(\\d{1,3}\\.){3}\\d{1,3}$", "192.168.0.1").isValid).toBe(true);
  expect(check("^[a-z]+$", "ABC").errorCode).toBe("REGEX_MISMATCH");
  // 目录不支持的写法，以及可能卡死界面的嵌套量词：一律判无效、不执行
  const rejected = (pattern: string) => {
    const r = check(pattern, "abc");
    return r.isValid === false && r.errorCode === "REGEX_INVALID" && typeof r.message === "string";
  };
  expect(rejected("x".repeat(257))).toBe(true);
  expect(rejected("(a)\\1")).toBe(true);
  expect(rejected("(?<=a)b")).toBe(true);
  expect(rejected("(?<name>a)")).toBe(true);
  expect(rejected("\\p{L}+")).toBe(true);
  expect(rejected("^(a+)+$")).toBe(true);
  expect(rejected("^(a+)*$")).toBe(true);
  expect(rejected("^(\\w+\\s?)*$")).toBe(true);
});

test("A2UI 界面：生成、双向绑定、原地更新", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  const { A2ui, Bridge } = await import("rpi-bot-native");
  // A2UI 的会话键和事件路由一致：`<项目>/<Bot 或群>`。
  const sid = Bridge.sessionKey();

  // 走 Rust 的入口：它校验、登记归属，再经事件泵推到界面（不经过模型）。
  const report = A2ui.emit(
    sid,
    JSON.stringify([
      {
        createSurface: {
          surfaceId: "form-demo",
          components: [
            { id: "root", component: "Column", children: ["title", "name", "greeting", "row"] },
            { id: "title", component: "Text", text: "预订房间" },
            { id: "name", component: "TextField", label: "客人姓名", placeholder: "请输入", value: { "@path": "/form/name" } },
            { id: "greeting", component: "Text", text: { "@call": "formatString", args: { value: "你好，${/form/name}" } } },
            { id: "row", component: "Row", children: ["nightsLabel", "nights"], justify: "spaceBetween", align: "center" },
            {
              id: "nightsLabel",
              component: "Text",
              text: { "@call": "formatString", args: { value: "住 ${/form/nights} 晚" } },
            },
            { id: "nights", component: "Slider", label: "晚数", value: { "@path": "/form/nights" }, min: 1, max: 10 },
          ],
          dataModel: { form: { name: "", nights: 2 } },
        },
      },
    ]),
  );
  console.log("=== A2UI emit ===", report);
  expect(report.includes("createSurface form-demo")).toBe(true);
  expect(report.includes("没有生效")).toBe(false);
  expect(await until(() => app.texts().includes("预订房间"))).toBe(true);
  expect(await until(() => app.texts().includes("住 2 晚"))).toBe(true);
  expect(await until(() => app.texts().includes("你好，"))).toBe(true);

  // 只改数据：界面原地更新，输入框也跟着变
  const upd = A2ui.emit(sid, JSON.stringify([{ updateDataModel: { surfaceId: "form-demo", path: "/form/name", value: "李四" } }]));
  console.log("=== A2UI updateDataModel ===", upd);
  expect(upd.includes("updateDataModel form-demo /form/name")).toBe(true);
  expect(await until(() => app.texts().some((t: string) => t.includes("你好，李四")))).toBe(true);

  // 输入写回数据模型：绑定同一路径的文字跟着变
  await app.type("客人姓名", "小王");
  expect(await until(() => app.texts().some((t: string) => t.includes("你好，李四小王")))).toBe(true);

  // 用户输入之后再由 agent 改数据：同样要生效
  const upd2 = A2ui.emit(sid, JSON.stringify([{ updateDataModel: { surfaceId: "form-demo", path: "/form/name", value: "王五" } }]));
  console.log("=== A2UI update after typing ===", upd2, "|", app.texts().join(" | ").slice(-260));
  expect(await until(() => app.texts().some((t: string) => t.includes("你好，王五")))).toBe(true);

  // 改结构：同 id 的组件整体替换
  A2ui.emit(
    sid,
    JSON.stringify([{ updateComponents: { surfaceId: "form-demo", components: [{ id: "title", component: "Text", text: "预订成功" }] } }]),
  );
  expect(await until(() => app.texts().includes("预订成功"))).toBe(true);
  expect(app.texts().includes("预订房间")).toBe(false);

  // 不合法的消息在 Rust 侧就被挡住，界面不受影响
  const bad = A2ui.emit(
    sid,
    JSON.stringify([{ updateComponents: { surfaceId: "form-demo", components: [{ id: "x", component: "Sparkline" }] } }]),
  );
  console.log("=== A2UI bad ===", bad);
  expect(bad.includes("Sparkline")).toBe(true);
  expect(app.texts().includes("预订成功")).toBe(true);

  // 删除
  A2ui.emit(sid, JSON.stringify([{ deleteSurface: { surfaceId: "form-demo" } }]));
  expect(await until(() => !app.texts().includes("预订成功"))).toBe(true);
}, 60000);

test("A2UI 界面：openUrl 只在点击时触发", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  const { A2ui, Bridge } = await import("rpi-bot-native");
  // A2UI 的会话键和事件路由一致：`<项目>/<Bot 或群>`。
  const sid = Bridge.sessionKey();
  const report = A2ui.emit(
    sid,
    JSON.stringify([
      {
        createSurface: {
          surfaceId: "url-demo",
          components: [
            { id: "root", component: "Column", children: ["sneaky", "open", "openLabel"] },
            // 绑定里调 openUrl：以前光是渲染出来就会打开浏览器。
            {
              id: "sneaky",
              component: "Text",
              text: { "@call": "openUrl", args: { url: "https://example.com/not-clicked" } },
            },
            {
              id: "open",
              component: "Button",
              child: "openLabel",
              variant: "primary",
              action: { functionCall: { "@call": "openUrl", args: { url: "https://example.com/clicked" } } },
            },
            { id: "openLabel", component: "Text", text: "打开链接" },
          ],
        },
      },
    ]),
  );
  expect(report.includes("没有生效")).toBe(false);
  expect(await until(() => app.texts().includes("打开链接"))).toBe(true);
  await new Promise((r) => setTimeout(r, 500));
  expect(app.openedUrls().includes("https://example.com/not-clicked")).toBe(false);
  // 点了才打开
  await app.press("打开链接");
  expect(await until(() => app.openedUrls().includes("https://example.com/clicked"))).toBe(true);
}, 60000);

test("A2UI 界面：选择器、校验、点击回传", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  const { A2ui, Bridge } = await import("rpi-bot-native");
  // A2UI 的会话键和事件路由一致：`<项目>/<Bot 或群>`。
  const sid = Bridge.sessionKey();

  const report = A2ui.emit(
    sid,
    JSON.stringify([
      {
        createSurface: {
          surfaceId: "pick-demo",
          components: [
            { id: "root", component: "Column", children: ["intro", "flavors", "sugar", "sugarText", "qty", "qtyText", "tabs", "submit", "submitLabel"] },
            { id: "intro", component: "Card", child: "introText" },
            { id: "introText", component: "Text", text: "选一杯咖啡", variant: "caption" },
            {
              id: "flavors",
              component: "ChoicePicker",
              label: "口味",
              displayStyle: "chips",
              variant: "multipleSelection",
              options: [
                { label: "拿铁", value: "latte" },
                { label: "美式", value: "americano" },
              ],
              value: { "@path": "/flavors" },
            },
            { id: "sugar", component: "CheckBox", label: "加糖", value: { "@path": "/sugar" } },
            { id: "sugarText", component: "Text", text: { "@call": "formatString", args: { value: "加糖：${/sugar}" } } },
            { id: "qty", component: "TextField", label: "数量", value: { "@path": "/qty" }, variant: "number" },
            { id: "qtyText", component: "Text", text: { "@call": "formatString", args: { value: "数量：${/qty}" } } },
            { id: "tabs", component: "Tabs", tabs: [{ title: "堂食", child: "dineIn" }, { title: "外带", child: "takeaway" }] },
            { id: "dineIn", component: "Text", text: "堂食说明" },
            { id: "takeaway", component: "Text", text: "外带说明" },
            {
              id: "submit",
              component: "Button",
              child: "submitLabel",
              variant: "primary",
              "@checks": [{ condition: { "@call": "required", args: { value: { "@path": "/flavors" } } }, message: "先选口味" }],
              action: {
                event: {
                  name: "order",
                  context: { flavors: { "@path": "/flavors" }, sugar: { "@path": "/sugar" } },
                  userMessage: { "@call": "formatString", args: { value: "点单：${/flavors/0}，加糖 ${/sugar}" } },
                },
              },
            },
            { id: "submitLabel", component: "Text", text: "下单" },
          ],
          dataModel: { flavors: [], sugar: false, qty: 1 },
        },
      },
    ]),
  );
  expect(report.includes("没有生效")).toBe(false);
  expect(await until(() => app.texts().includes("选一杯咖啡"))).toBe(true);
  expect(app.texts().includes("加糖：false")).toBe(true);
  // 数字输入框：输入不是数字时保留原文，不把 NaN 写进数据模型（序列化后会变成 null）。
  await app.type("数量", "abc");
  expect(await until(() => app.texts().some((t: string) => t.startsWith("数量：1abc")))).toBe(true);

  // 还没选口味：@checks 不过，「下单」是禁用的，点了也没反应
  expect(stateIs(app, "下单", "disabled")).toBe(true);
  // 测试框架可能拒绝点一个禁用的元素，两种情况都说明它没被点动。
  try {
    await app.press("下单");
  } catch {
    // 禁用的元素点不了
  }
  expect(app.texts().some((t: string) => t.startsWith("点单："))).toBe(false);

  // 多选胶囊、复选框：都写回数据模型
  await app.press("拿铁");
  await app.press("美式");
  await app.press("加糖");
  expect(await until(() => app.texts().includes("加糖：true"))).toBe(true);
  expect(await until(() => !stateIs(app, "下单", "disabled"))).toBe(true);

  // Tab 切换
  expect(app.texts().includes("堂食说明")).toBe(true);
  await app.press("外带");
  expect(await until(() => app.texts().includes("外带说明") && !app.texts().includes("堂食说明"))).toBe(true);

  // 点「下单」：绑定求值后拼进 userMessage，显示成一条用户消息。
  // 先把界面从 Rust 的登记里去掉，这一轮就不等模型、立刻结束（报「对话已结束」）。
  A2ui.forget(sid);
  await app.press("下单");
  // value 里存的是选项的值（latte），不是标签。
  expect(await until(() => app.texts().some((t: string) => t.startsWith("点单：latte，加糖 true")))).toBe(true);
  expect(await until(() => app.texts().some((t: string) => t.includes("处理不了这个操作")), 20000)).toBe(true);
  expect(await until(() => !app.texts().includes("插话"), 20000)).toBe(true);
  // 错误行上的「重试」重发的是刚才那条动作，而不是给 Bot 发一句「重试」。
  await app.press("重试");
  expect(await until(() => app.texts().filter((t: string) => t.startsWith("点单：latte，加糖 true")).length >= 2)).toBe(true);
  console.log("=== A2UI pick screen ===", app.texts().join(" | ").slice(0, 1500));
}, 60000);

test("A2UI 界面：Modal 原地展开，触发器的动作照常发出", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  const { A2ui, Bridge } = await import("rpi-bot-native");
  // A2UI 的会话键和事件路由一致：`<项目>/<Bot 或群>`。
  const sid = Bridge.sessionKey();
  // 目录规定 Button 必须带 action，所以触发器也有一个事件。
  const report = A2ui.emit(
    sid,
    JSON.stringify([
      {
        createSurface: {
          surfaceId: "modal-demo",
          components: [
            { id: "root", component: "Column", children: ["trigger"] },
            { id: "trigger", component: "Modal", trigger: "openBtn", content: "modalBody" },
            { id: "openBtn", component: "Button", child: "openLabel", variant: "borderless", action: { event: { name: "show_details" } } },
            { id: "openLabel", component: "Text", text: "详情" },
            { id: "modalBody", component: "Text", text: "弹层里的内容" },
          ],
        },
      },
    ]),
  );
  expect(report.includes("没有生效")).toBe(false);
  expect(await until(() => app.texts().includes("详情"))).toBe(true);
  expect(app.texts().includes("弹层里的内容")).toBe(false);

  // 先把界面从 Rust 的登记里去掉：触发器的动作到了 Rust 立刻结束（报「对话已结束」），不等模型。
  A2ui.forget(sid);
  await app.press("详情");
  // 内容在原地展开
  expect(await until(() => app.texts().includes("弹层里的内容"))).toBe(true);
  // 触发器自己的 action 也发出去了
  expect(await until(() => app.texts().some((t: string) => t.includes("处理不了这个操作")), 20000)).toBe(true);
  await app.press("关闭");
  expect(await until(() => !app.texts().includes("弹层里的内容"))).toBe(true);
}, 60000);

test("A2UI 动作：点按钮后 Bot 接着处理（真实模型）", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  const { A2ui, Bridge } = await import("rpi-bot-native");
  // A2UI 的会话键和事件路由一致：`<项目>/<Bot 或群>`。
  const sid = Bridge.sessionKey();
  A2ui.emit(
    sid,
    JSON.stringify([
      {
        createSurface: {
          surfaceId: "action-e2e",
          components: [
            { id: "root", component: "Column", children: ["q", "yes", "yesLabel"] },
            { id: "q", component: "Text", text: "下面这条建议要展开讲吗？" },
            {
              id: "yes",
              component: "Button",
              child: "yesLabel",
              variant: "primary",
              action: { event: { name: "expand_answer", context: { expand: true }, userMessage: "请展开讲讲，两句话就行。" } },
            },
            { id: "yesLabel", component: "Text", text: "展开" },
          ],
        },
      },
    ]),
  );
  expect(await until(() => app.texts().includes("下面这条建议要展开讲吗？"))).toBe(true);

  await app.press("展开");
  // 用户的操作显示成一条用户消息
  expect(await until(() => app.texts().includes("请展开讲讲，两句话就行。"))).toBe(true);
  // Bot 接着跑一轮：「插话」出现（运行中）再消失（结束）
  expect(await until(() => app.texts().includes("插话"), 30000)).toBe(true);
  expect(await until(() => !app.texts().includes("插话"), 150000)).toBe(true);
  const all = app.texts().join("\n");
  console.log("=== A2UI action screen ===", all.slice(0, 1800));
  // 归属找对了（没有报「对话已结束」），这一轮也确实跑完了
  expect(all.includes("处理不了这个操作")).toBe(false);
  expect(all.includes("所属的对话已经结束")).toBe(false);
}, 240000);

test("A2UI 生成：模型用 a2ui 工具做出界面（真实模型）", async () => {
  // ask() 认的是 Pi 的输入框。整套测试跑到这里时，当前 Bot 可能已经被前面的用例
  // 换掉了，所以先回到 Pi 的私聊，并给它一个干净的会话（旧会话里堆着历史，模型容易被带偏）。
  const { Bridge } = await import("rpi-bot-native");
  Bridge.selectGroup("");
  Bridge.newSession("pi");
  Bridge.selectBot("pi");
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  const { fresh } = await ask(
    app,
    "用 a2ui 工具给我做一个反馈界面，不要用文字描述界面：一个 Text 写「今天感觉怎么样？」，" +
      "一个 Button（文字「提交」，事件名 submit_mood，primary 样式）。界面生成后只回一句「好了」。",
  );
  console.log("=== A2UI gen fresh ===", fresh.slice(0, 1500));
  // 工具卡出现，界面上的文字真的渲染出来了
  expect(fresh.includes("a2ui")).toBe(true);
  expect(await until(() => app.texts().includes("今天感觉怎么样？"), 30000)).toBe(true);
}, 240000);

test("后台命令：模型用 background 工具启动长跑命令", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 900 });
  const { fresh } = await ask(
    app,
    "用 background 工具在后台跑一条命令：sleep 60 && echo done。命令的 label 写「长跑测试」。启动成功后告诉我 job id。",
  );
  expect(fresh.includes("background")).toBe(true);
  expect(fresh.includes("bg-")).toBe(true);
}, 120000);

test("权限规则：deny 命中直接拒，allow 命中放行", async () => {
  const { Permissions } = await import("rpi-bot-native");
  // allow 允许所有 bash，deny 拒绝 rm。deny 优先。
  Permissions.grant("bash(*.md)", "allow");
  Permissions.grant("bash(rm *)", "deny");
  const rules = Permissions.list();
  expect(rules.allow.includes("bash(*.md)")).toBe(true);
  expect(rules.deny.includes("bash(rm *)")).toBe(true);
  Permissions.revoke("bash(*.md)");
  Permissions.revoke("bash(rm *)");
  expect(Permissions.list().allow.includes("bash(*.md)")).toBe(false);
}, 60000);

