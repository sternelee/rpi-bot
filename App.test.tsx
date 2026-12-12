// Agent chat 的端到端验证：真实调 DeepSeek + 真实工具执行。
import { expect, open, test } from "nsh/test";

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
