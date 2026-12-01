/**
 * 「运行项目」意图判断：按「动词 × 对象」的组合判断，不维护固定句子表。
 *
 * 目标：不管用户说「运行项目」「启动一下服务」「把项目跑起来」「run the app」
 * 还是只回一句「跑一下」，都能落到同一条自动检测 + 终端启动的流程；
 * 而「运行测试」「服务起不来怎么办」「项目结构是什么」不会被误判成启动。
 *
 * 纯函数、零依赖，便于用回归脚本直接验证。
 */

/** 中文启动动词（长的在前，避免「跑」抢先吃掉「跑起来」）。 */
const ZH_RUN_VERBS = [
  "重新启动",
  "重新运行",
  "重新跑",
  "重启",
  "重开",
  "重跑",
  "运行起来",
  "启动起来",
  "跑起来",
  "拉起来",
  "开起来",
  "弄起来",
  "跑一跑",
  "跑一下",
  "跑起",
  "拉起",
  "开一下",
  "起一下",
  "启动",
  "运行",
  "跑",
];

/** 中文「启动对象」：只有出现其中之一，或只剩动词本身，才算启动请求。 */
const ZH_OBJECTS = [
  "项目",
  "工程",
  "应用",
  "程序",
  "服务",
  "服务器",
  "前端",
  "后端",
  "网页",
  "网站",
  "界面",
  "本地服务",
  "本地服务器",
  "开发服务器",
  "接口服务",
  "接口",
  "应用服务",
];

/** 不影响判断的语气/客套/代词。 */
const ZH_FILLERS = [
  "帮我",
  "帮忙",
  "麻烦",
  "给我",
  "请",
  "一下",
  "一哈",
  "吧",
  "啊",
  "呀",
  "呗",
  "哦",
  "哈",
  "谢谢",
  "快点",
  "赶紧",
  "现在",
  "马上",
  "先",
  "把",
  "让",
  "给",
  "它",
  "这个",
  "那个",
  "当前",
  "本地",
  "的",
  "了",
  "起来",
];

/** 这些是别的动作，命中就不当作启动（避免「运行测试」被拉起来）。 */
const OTHER_ACTIONS =
  /测试|单测|用例|lint|构建|打包|编译|安装|部署|发布|检查|格式化|提交|推送|撤回|回滚|迁移|压测|benchmark|bench/i;

/** 明确的否定/停止。 */
const NEGATION = /^(?:别|不要|不用|先别|暂时别|停止|停掉|关掉|关闭|关一下|杀掉|kill)/i;

/** 状态/原因类问句：不是「去启动」，而是问它现在怎么样。 */
const STATUS_QUESTION =
  /怎么样|如何|状态|正常吗|正常么|为什么|为啥|是否正常|有没有(?:报错|启动)|日志|报错|失败|错误|怎么办/;

/** 请求语气词：出现时，问句也按「请帮我启动」处理。 */
const POLITE_REQUEST = /帮我|帮忙|麻烦|请你|请帮|给我|现在|马上|赶紧|快点/;

function stripZh(text: string, tokens: string[]): string {
  let out = text;
  for (const tk of [...tokens].sort((a, b) => b.length - a.length)) {
    out = out.split(tk).join(" ");
  }
  return out.replace(/[，。！？、,.!?;；:：（）()\s]+/g, "");
}

/** 英文/通用写法（run the app、start dev server、spin up the server、get it running…）。 */
function isEnglishRunRequest(t: string): boolean | null {
  const verb = /\b(run|start|launch|serve|boot|spin\s+up|fire\s+up|bring\s+up|restart)\b/i.test(t);
  if (!verb) return null;
  if (/\b(test|tests|lint|build|install|deploy|migrate)\b/i.test(t)) return false;
  const obj =
    /\b(project|app|application|server|service|dev\s+server|site|website|frontend|backend|api|it|this|that)\b/i.test(
      t,
    );
  if (obj) return true;
  // 只说了动词：run / start / launch it
  const rest = t
    .replace(
      /\b(run|start|launch|serve|boot|spin\s+up|fire\s+up|bring\s+up|restart|please|now|it|the|this|that|up)\b/gi,
      " ",
    )
    .replace(/[^a-z]+/g, "");
  return rest.length === 0;
}

/** 是否为「运行/启动项目」请求。 */
export function isRunProjectRequest(text: string): boolean {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 160) return false;
  const t = raw.toLowerCase();

  if (NEGATION.test(t)) return false;
  if (OTHER_ACTIONS.test(t)) return false;
  if (STATUS_QUESTION.test(t) && !POLITE_REQUEST.test(t)) return false;

  // 显式斜杠命令
  if (/^\/(?:run|start|serve)(?:\s|$)/i.test(raw)) return true;

  const en = isEnglishRunRequest(t);
  if (en === true) return true;
  if (en === false) return false;

  const hasVerb = ZH_RUN_VERBS.some((v) => t.includes(v));
  if (!hasVerb) return false;

  // 有对象（项目/服务/前端/dev…）或指定了入口文件 → 启动请求
  if (ZH_OBJECTS.some((o) => t.includes(o))) return true;
  if (/\b[\w./-]+\.(?:py|js|mjs|cjs|ts|tsx|go|rb|java|sh)\b/i.test(raw)) return true;

  // 只剩动词（含语气词）：「跑一下」「运行」「帮我启动」→ 启动请求；
  // 「启动不了」「运行得慢」会剩下实词，不放行。
  const rest = stripZh(t, [...ZH_RUN_VERBS, ...ZH_FILLERS, ...ZH_OBJECTS]);
  return rest.length === 0;
}
