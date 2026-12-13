// 在同一份现有通知库上比较检索结果，不调用对话模型，也不把问题或向量写回数据库。
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { academicCalendar, noticeScope } from "../src/lib/agent/calendar.ts";
import { buildHarness } from "../src/lib/agent/harness.ts";
import { createRetrieval } from "../src/lib/agent/retrieval.ts";
import { noticeVectors, nearest, similarityThreshold } from "../src/lib/agent/semantic.ts";
import { bgeM3 } from "../src/lib/notices/embedding.ts";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { dataDir } from "../src/lib/site/paths.ts";
import { exact, paraphrase, multi, metrics, weekly } from "./notice-samples.mjs";

const now = new Date("2026-12-13T12:00:00+08:00");
const calendar = academicCalendar(now);
const client = bgeM3();
if (!client) throw new Error("请配置独立的 EMBEDDING_API_KEY。");
const index = new NoticeIndex(dataDir, { readOnly: true });
const db = new DatabaseSync(join(dataDir, "notices.sqlite"), { readOnly: true });
const version = () => db.prepare("PRAGMA data_version").get().data_version;
const vectors = noticeVectors(index, client);
const graduate = "courses/8913", csp = "campus/9773", cet = "campus/9893", hall = "campus/9913";
const course = "campus/8953";

// 正例取指定通知的最佳片段，负例取全库最相似片段。与下方验收问题分开。
const calibration = [
  ["本周末考外语前要备齐哪些证件", cet], ["教学楼封起来后还开放哪个教室", hall],
  ["没抽中课还能在第二轮报吗", course], ["换专业导致两门课时间冲突怎么选", course],
  ["体育补考在哪边集合", "campus/9163"], ["第一次英语分级考是不是自愿的", "campus/9193"],
  ["上辅修要去主校区坐哪趟车", "campus/9203"], ["CSP现场考试从几点开始", csp],
  ...["大连周末下雨吗", "学生宿舍宽带充值", "毕业证丢了怎么补发", "海边看日出在哪里", "公交卡退余额流程",
    "机票能不能退", "做饭怎样好吃", "宠物店地址", "食堂饭菜多少钱", "学生证坐火车能打几折",
    "如何开图书馆自习室", "篮球校队怎么报名"].map(q => [q]),
];
const oral = [
  ["别人把课退掉后我啥时候能捡漏？", [course]],
  ["选的人太多是拼手速还是抽签？", [course]],
  ["四六级那天教学楼进不去，去哪儿自习？", [hall]],
  ["有课撞车了能不能申请两门一起上？", [course]],
  ["网上的通识一学期最多能报几门？", [course]],
  ["只想看一下有哪些课能报，可以提前进去逛吗？", [course]],
  ["开学后还来得及把不想上的课换掉吗？", [course]],
  ["实验课在系统里点完还要再选一次吗？", [course]],
  ["还没评教会影响我下一次选课吗？", [course]],
  ["四级进考场得出示什么材料？", [cet]],
  ["六级下午几点以后就不让进了？", [cet]],
  ["外语等级考试可以带手机进去吗？", [cet]],
  ["十二月十二号教学楼哪两个区进不去？", [hall]],
  ["大一不参加英语摸底会从哪个级别起步？", ["campus/9193"]],
  ["一年级想学人工智能，连小理上有哪门网课？", ["campus/9353"]],
  ["线代去机房做练习要带自己的电脑吗？", ["campus/9713"]],
  ["日语听说重考要自己带接收设备吗？", ["campus/9143"]],
  ["篮球没考过，补测要提早多久去集合？", ["campus/9163"]],
  ["读研的同学期末集中在哪一周考？", [graduate]],
  ["非新生硕士想重新修一门课，什么时候能操作？", ["courses/9003"]],
  ["想参加十二月的编程能力认证，团体报考有优惠吗？", [csp]],
  ["刚入学的研究生选课系统从哪登录？", ["courses/9113"]],
  ["经济学原理这门课第几周考？", ["campus/9323"]],
  ["去主校区上微专业课程要不要领坐车的凭证？", ["campus/9203"]],
];
const followUps = [
  ["学院帮忙付钱的报名什么时候结束？", [csp], "第44次CSP认证怎么报名？", [csp]],
  ["那辅修呢？", [course], "这学期本科生补退选什么时候结束？", [course]],
  ["第二条通知的附件是什么？", [weekly[0]], "第16周有什么通知？", [hall, weekly[0]]],
  ["那自己交钱的最晚能拖到哪天？", [csp], "第44次CSP报名截止时间", [csp]],
  ["第二个附件是哪个？", [course], "开发区校区本科选课指南", [course]],
  ["那去哪儿领乘车证呢？", ["campus/9203"], "上辅修课怎么坐车？", ["campus/9203"]],
];
const unrelated = [
  "月球离太阳有多远？", "手机屏幕碎了去哪里修？", "家用打印机怎么换墨盒？",
  "今晚有流星雨吗？", "吉他弦断了如何更换？", "大连地铁末班车几点？",
  "学生公寓洗衣机怎么预约？", "图书馆馆际互借怎么操作？",
];

async function calibrate() {
  const positive = [], negative = [];
  for (const [question, target] of calibration) {
    const harness = buildHarness({ question, history: [] }, calendar, now);
    const { vector, digest } = await vectors.encode(harness.query([question]), AbortSignal.timeout(120000));
    const docs = vectors.snapshot(digest);
    if (!docs) throw new Error("本机向量库未就绪。");
    const pool = target ? docs.filter(d => d.article.key === target) : docs;
    if (!pool.length) throw new Error("缺少校准通知。");
    const score = nearest(pool, vector, {}, -1)[0].similarity;
    (target ? positive : negative).push(score);
  }
  console.log(JSON.stringify({ minPositive: Math.min(...positive), maxNegative: Math.max(...negative), threshold: similarityThreshold }));
}

const latencies = [];
async function compare([term, targets, previous, keys = []]) {
  const terms = [term].flat();
  const question = terms.join(" ");
  if ([...targets, ...keys].some(k => !index.read(k))) throw new Error("本地快照缺少验收通知。");
  const references = keys.map((key, i) => {
    const article = index.read(key);
    return { key, number: i + 1, title: article.title, date: article.date, files: article.attachments.map(a => a.name) };
  });
  const history = previous ? [{ question: previous, references }] : [];
  const harness = buildHarness({ question, history }, calendar, now);
  const scope = noticeScope(question, calendar);
  const original = index.search({ terms, scope });
  const trace = [];
  const tools = createRetrieval(index, harness, AbortSignal.timeout(10000), e => trace.push(e), vectors);
  await tools.run({ type: "tool_use", id: "test", name: "search_notices", input: { terms } }, 1);
  const event = trace[0];
  if (event.semantic && !["ok", "below-threshold"].includes(event.semantic.status)) throw new Error(event.semantic.status);
  if (event.semantic) latencies.push(event.ms);
  const ranks = hits => targets.map(key => hits.findIndex(h => h.key === key) + 1);
  return { v3: ranks(original), v4: ranks(event.hits), semantic: event.hits.filter(h => h.ranks.semantic).length };
}

try {
  const before = version();
  await calibrate();
  let failed = false;
  for (const [name, cases] of [["original", [...exact, ...paraphrase, ...multi]], ["oral", oral], ["follow", followUps]]) {
    const samples = [];
    for (const sample of cases) {
      const result = await compare(sample);
      samples.push(result);
      console.log(JSON.stringify({ group: name, id: samples.length, ...result }));
    }
    const v3 = metrics(samples.map(r => r.v3)), v4 = metrics(samples.map(r => r.v4));
    const lost = samples.filter(r => r.v3.some((rank, j) => rank && !r.v4[j])).length;
    console.log(JSON.stringify({ name, count: cases.length, v3, v4, lost }));
    if (name === "original") {
      const exactMisses = samples.slice(0, exact.length).filter(r => r.v4.includes(0)).length;
      console.log(JSON.stringify({ exact: exact.length, exactMisses }));
      if (exactMisses || v4.recall20 < v3.recall20) failed = true;
    }
    if (name === "oral" && (v4.recall10 <= v3.recall10 || v4.mrr <= v3.mrr || !samples[0].v4[0])) failed = true;
    if (name === "follow" && samples.some(r => !r.v4[0])) failed = true;
  }
  const negatives = [];
  for (const question of unrelated) negatives.push((await compare([question, []])).semantic);
  latencies.sort((a, b) => a - b);
  console.log(JSON.stringify({ unrelated: negatives, medianMs: latencies[Math.floor(latencies.length / 2)],
    p95Ms: latencies[Math.floor(latencies.length * 0.95)] }));
  if (before !== version()) throw new Error("评估时通知库有更新，请重新对照。");
  if (failed || negatives.some(n => n > 0)) process.exitCode = 1;
} finally {
  db.close();
  index.close();
}
