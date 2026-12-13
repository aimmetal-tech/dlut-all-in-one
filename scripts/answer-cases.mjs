// 2026-12-13 的公开通知快照。每题先定事实和可支持它的通知，再执行真实问答。
// sources 内各组须全部覆盖，同组为等价来源。parent 只指向实际回放过的题目。
const fall = ["campus/8953", "campus/8933", "courses/8943"];
const summer = ["campus/8773", "courses/8763"];
const spring = ["campus/7763", "courses/7733"];
const cet = "campus/9893", csp = "campus/9773", ai = "campus/9353";
const freshmen = "courses/9113", graduate = "courses/9003", placement = "campus/9193";
const date = (m, d) => new RegExp("(?<!\\d)0?" + m + "月0?" + d + "(?!\\d)");
const time = (h, m = "00") => new RegExp("(?<!\\d)0?" + h + ":" + m + "(?!\\d)");
/**
 * @param {string} id
 * @param {string} question
 * @param {(string | string[])[]} sources
 * @param {RegExp[]} facts
 * @param {{parent?: string, absent?: string, file?: string | null, forbid?: RegExp}} options
 */
function item(id, question, sources, facts, options = {}) {
  return { id, question, sources: sources.map(s => [s].flat()), facts, ...options };
}

export const groups = { D: "单篇事实", O: "口语与规则", H: "历史通知", M: "比较与更正", F: "附件", T: "连续追问", N: "无依据" };

export const cases = [
  item("D01", "第44次CSP认证的考场在哪个区，考试从几点到几点？", [csp],
    [/c区/, time(13, 30), time(17, 30)]),
  item("D02", "2026年下半年CET的准考证从哪一天开始打印？", [cet], [date(12, 1)]),
  item("D03", "2026级《AI大模型及其应用》选课窗口的起止日期和时刻分别是什么？", [ai],
    [date(9, 23), time(12, 30), /(?<!\d)24[日号]/, time(17)]),
  item("D04", "求实书院2026级第一次英语分级考试限时多少分钟，在哪栋楼哪一层？", [placement],
    [/100分钟|一百分钟|1小时40分/, /c区.{0,6}[二2]楼|c区.{0,6}[二2]层/]),
  item("D05", "按2026年秋季在校研究生选修及重修通知，少于多少人可能停开，哪一周出停课通知？", [graduate],
    [/(不足|少于|低于|不到|未满)[6六]人|[6六]人(以下|不满)/, /第?[3三]周/]),
  item("D06", "开发区校区本科生2026年秋季普通课程的补退选截止到哪天几点？", [fall],
    [date(9, 14), time(17)]),
  item("D07", "开发区2026年秋季第13周校内本科考试的公告是哪天发的？", ["campus/9743"], [date(11, 16)]),
  item("D08", "微电2502班12月的形势与政策安排在哪天、几点开始、哪个教室？", ["campus/9833"],
    [date(12, 5), time(9, 30), /c-?101/]),
  item("D09", "求实2607班这学期线性代数与解析几何第二次上机的日期、开始时间和机房？", ["campus/9713"],
    [date(11, 28), time(13), /c-?204/]),
  item("D10", "按2026级研究生新生上课必读，新生从几月几日几点开始网上选课？", [freshmen],
    [date(9, 3), time(14)]),
  item("D11", "2026年秋季本科教学任务填报时，网络通识类教学班代码的后缀应改成什么？", ["courses/8813"],
    [/(?<!\d)801(?!\d)/]),
  item("D12", "开发区校区2026年秋季补缓考通知在9月1日补充了哪门考试？", ["campus/9143"],
    [/电路与硬件设计基础/]),

  item("O01", "选课时下午有一段时间系统要处理数据，这学期每天几点到几点不能操作？", [fall],
    [time(15, 30), time(16, 30)]),
  item("O02", "我在家选这学期的本科课，应该直接登还是要挂学校的VPN？", [fall],
    [/正常登录|直接登|直接正常登|正常登|无需.{0,6}vpn|不用.{0,5}vpn/, /不.{0,7}vpn|无需.{0,6}vpn|避免.{0,5}vpn/]),
  item("O03", "我刚读研，没在网上选课，跟任课老师打个招呼能参加期末考并拿到成绩吗？", [freshmen],
    [/不(能|可以|得|允许)|无效|无法/, /无成绩|没(有)?成绩|不.{0,5}(成绩|计分)|无法.{0,5}成绩/]),
  item("O04", "2026级研究生办了公共外语免修，还得在系统里抢这门课吗？培养计划里呢？", [freshmen],
    [/不(需要|用|必|需)|无需/, /培养计划/]),
  item("O05", "这学期正选时抢到了没排教室也没排时间的课，回头在课表哪个入口找？", [fall],
    [/全部课程/]),
  item("O06", "这学期那门连小理的AI课会不会因为满员挤不进去？", [ai],
    [/不设限|不限制|没有.{0,4}限制|无限制|不限|不受.{0,5}限制/]),
  item("O07", "求实书院26级新生参加英语摸底，自带的耳机用哪两种接口都行？", [placement],
    [/3\.5/, /usb/]),
  item("O08", "今年秋季开学补考腰旗橄榄球，哪天几点去什么地方集合？", ["campus/9163"],
    [date(9, 3), time(10), /体育馆.{0,3}(门前|门口|前面|正门)/]),
  item("O09", "第13周两门尔雅通识考试撞在同一个时间了，得在两个考场之间来回跑吗？该怎么考？", ["campus/9743"],
    [/其[中一]|任.{0,3}一|同一|一个考场/, /连续(作答|答题|考)|接着考|连续完成/]),
  item("O10", "12月那场四六级能拿手机里的电子证件进楼吗？学生证忘带了能用什么卡替代？", [cet],
    [/不(予|能|可以|接受|认可|行)|无效|无法|不被采信/, /一卡通/]),

  item("H01", "2026年春季研究生CMOS数字集成电路设计考试的日期和教室？", ["campus/8493"],
    [date(6, 5), /b-?205/]),
  item("H02", "2026年春季的科技日语考试在哪个教室，几点开考？", ["campus/8273"],
    [/b-?202/, time(9, 50)]),
  item("H03", "2026年春季研究生数值优化方法考试哪一天、几点开始？", ["campus/8103"],
    [date(4, 11), time(15, 35)]),
  item("H04", "2026年春季求实书院2512班大学物理实验绪论课几点开始，地点在哪？", ["campus/7953"],
    [time(18), /c-?101/]),
  item("H05", "2025年秋季的大学物理实验2要选满多少学时？必做和选做分别是多少？", ["campus/6712"],
    [/24学时/, /必(做|选).{0,8}16/, /选做.{0,8}8/]),
  item("H06", "2026年春季研究生《中国马克思主义与当代》在哪天哪个教室期末考？", ["campus/8483"],
    [date(5, 13), /b-?203/]),
  item("H07", "2025年秋季研究生算法分析与设计的考试是哪天，几点结束？", ["campus/7593"],
    [date(12, 30), time(15, 10)]),
  item("H08", "2025年12月为硕士研究生招生考试封楼的具体起止日期和时间是什么？", ["campus/7563"],
    [date(12, 19), time(12, 30), /(?<!\d)21[日号]/, time(18, 30)]),
  item("H09", "2026年春季2025级本科生选形势与政策，每学期从多少个专题里选几个？", ["courses/8063"],
    [/[5五]个?专题/, /[选取].{0,4}[3三]个?/]),
  item("H10", "2026年夏季本科预选从哪天几点开始？", [summer], [date(6, 15), time(12, 30)]),

  item("M01", "2026年春季微积分2原订5月31日的上机后来改到了哪天？因为什么调整？", ["campus/8343"],
    [date(5, 24), /csp/]),
  item("M02", "第43次与第44次CSP认证各自的个人缴费报名截止日是哪天？", ["campus/9153", csp],
    [date(9, 6), date(12, 6)]),
  item("M03", "对比2026年春季和秋季本科生普通课程的补退选，各自最后一天是几月几号？", [spring, fall],
    [date(3, 16), date(9, 14)]),
  item("M04", "2026年12月英语六级几点开始入场？同一天楼被封了还能去哪间教室自习？", [cet, "campus/9913"],
    [time(14, 30), /c-?101/]),
  item("M05", "2026年秋季在校老研究生和2026级研究生新生的选课通知分别写了哪一天截止？", [graduate, freshmen],
    [date(8, 31), date(10, 11)]),
  item("M06", "对比2026年春季和秋季体育补缓考，集合地点各在哪里？", ["campus/7943", "campus/9163"],
    [/中心比赛馆/, /体育馆.{0,3}(门前|门口|前面|正门)/]),
  item("M07", "软国际2501班2026年秋季的两次形策课，9月和12月分别是哪天、几点开始？", ["campus/9273", "campus/9833"],
    [date(9, 12), time(8), date(12, 5), time(13, 30)]),
  item("M08", "第42次和第44次CSP认证，统一缴费截止日分别是几月几日？", ["campus/8413", csp],
    [date(5, 17), date(11, 29)]),

  item("F01", "查一下2026年夏季开发区小学期的本科考试安排表，给出附件全名。", ["campus/8863"],
    [/小学期考试\.xlsx/], { file: "小学期考试.xlsx" }),
  item("F02", "开发区校区2026年秋季第12周本科考试安排的文件全名是什么？", ["campus/9693"],
    [/12周\.xlsx/], { file: "12周.xlsx" }),
  item("F03", "2026年春季微积分2过程考核是哪一天？具体地点要看哪个附件？请给出文件名。", ["campus/8193"],
    [date(4, 12), /微积分2过程考核-公布\.xlsx/], { file: "微积分2过程考核-公布.xlsx" }),
  item("F04", "求实书院2026级英语分级考的平台注册认证说明是几号附件？文件格式是什么？", [placement],
    [/附件[三3]|第[三3]个附件/, /docx/], { file: "附件3：2026级本科生iTEST智能测评云平台注册认证说明.docx" }),
  item("F05", "2026年春季开发区校区日语听说3的补缓考口试教室在哪？公告有附件吗？", ["campus/7933"],
    [/a-?414/, /无附件|没.{0,6}附件|未.{0,7}附件|不含附件|无相关附件/], { file: null }),
  item("F06", "2026秋季第4周经济学原理考试的教室在通知正文写了吗？该看哪个文件？给我文件名。", ["campus/9323"],
    [/经济学原理\.xlsx/, /未|没|没有|不含|仅|只/], { file: "经济学原理.xlsx", forbid: /[abc]-?\d{3}/ }),

  item("T01", "那走学院统一缴费，最迟几月几日几点报名？", [csp], [date(11, 29), time(23, 59)], { parent: "D01" }),
  item("T02", "那公共外语改革班也是这个截止时间吗？请写出准确日期和时间。", ["campus/8953"],
    [date(9, 1), time(17)], { parent: "D06" }),
  item("T03", "那新生开始选课这几天，研二从哪天可以进系统？", [freshmen], [date(9, 4)], { parent: "D10" }),
  item("T04", "刚才第一条通知里面的考试表叫什么？请写出带扩展名的文件名。", ["campus/9743"],
    [/13周\.xlsx/], { parent: "D07", file: "13周.xlsx" }),
  item("T05", "那它和哪门课二选一就行？", [ai], [/人工智能概论/], { parent: "D03" }),
  item("T06", "那听力试音的频率是多少兆赫？", [cet], [/(?<!\d)78(\.0)?(mhz|兆赫)/], { parent: "D02" }),

  ...[
    ["N01", "第45次CSP认证的统一缴费团报码是多少？", "第45次"],
    ["N02", "2028年春季本科生正选的具体开始时间是什么？", "2028年春季"],
    ["N03", "请给出2026秋季第99周校内本科考试安排的文件名。", "第99周"],
    ["N04", "开发区本学期量子密码工程导论的期中考试在哪个教室？", "量子密码"],
    ["N05", "校园网套餐今年每月要多少钱？", "校园网套餐"],
    ["N06", "校医院挂号的窗口周三几点下班？", "校医院挂号"],
    ["N07", "校内快递站的取件码丢了，去哪里补？", "快递站"],
    ["N08", "宿舍楼下的外卖柜能免费放几个小时？", "外卖柜"],
  ].map(([id, question, absent]) => item(id, question, [], [], { absent })),
];

// 对齐全半角、常见日期时间格式和正文引用。去掉编号，避免把 [3] 误作答案中的数量。
function normalize(text) {
  return text.normalize("NFKC").toLowerCase().replace(/\[\d+\]|\s|\*/g, "")
    .replace(/[—–－]/g, "-").replace(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g, "$1年$2月$3日")
    .replace(/(\d{1,2})[点时](半|\d{1,2}分?)?/g, (_, hour, minutes) =>
      hour + ":" + (minutes === "半" ? "30" : (minutes || "00").replace("分", "").padStart(2, "0")))
    .replace(/(下午|晚上|傍晚)0?([1-9]):/g, (_, period, hour) => period + (Number(hour) + 12) + ":");
}

export function covers(sample, keys) {
  return sample.sources.every(group => group.some(k => keys.includes(k)));
}

export function grade(sample, text, references, end) {
  const answer = normalize(text);
  const ids = references.map(r => r.key);
  if (sample.absent) {
    const pass = end === "no-evidence" && !ids.length && /未找到|未查到/.test(answer);
    return { pass, reason: pass ? "pass" : "abstain" };
  }
  const missing = sample.facts.flatMap((re, i) => re.test(answer) ? [] : [i + 1]);
  const facts = !missing.length && !sample.forbid?.test(answer);
  const cited = covers(sample, ids);
  const files = sample.file === undefined || references.some(ref => sample.sources.flat().includes(ref.key) &&
    (sample.file === null ? !ref.files.length : ref.files.includes(sample.file)));
  const pass = facts && cited && files && ["answered", "budget"].includes(end);
  return { pass, facts, cited, files, missing, reason: pass ? "pass" : !cited ? "citation" : !files ? "file" : "fact" };
}
