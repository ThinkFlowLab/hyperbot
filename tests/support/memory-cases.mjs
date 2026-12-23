// Synthetic independent users. No account data, projects or model-supplied labels.
export const topics = [
  ["I prefer window seats on flights.", "airplane seating preference"],
  ["I always pay in euros.", "preferred currency for payments"],
  ["My timezone is Europe/London.", "local time zone"],
  ["I write software in Rust.", "preferred programming language"],
  ["I prefer vegetarian meals.", "dietary preferences for dinner"],
  ["I always measure distance in kilometers.", "distance units for a route"],
  ["I prefer Monday as the start of my week.", "weekly calendar preferences"],
  ["My preferred audio format is FLAC.", "sound file type"],
  ["I always sign my emails as Sam.", "email signature"],
  ["I commute by bicycle.", "transportation to work"],
  ["My default shell is Zsh.", "terminal command interpreter"],
  ["I prefer dark mode.", "theme for the interface"],
  ["I work as a pediatrician.", "occupation and profession"],
  ["I always use the Oxford comma.", "punctuation style"],
  ["My first language is Italian.", "native tongue"],
  ["我不吃香菜。", "有哪些忌口"],
  ["我出差习惯乘坐高铁。", "商务旅行的交通方式"],
  ["我喜欢喝无糖咖啡。", "饮品偏好"],
  ["我平时用粤语交流。", "日常沟通语言"],
  ["我的常住地是苏州。", "居住城市"],
  ["我每周六去游泳。", "周末运动习惯"],
  ["我发票都用电子版。", "报销发票格式"],
  ["我习惯在清晨写作。", "创作时间偏好"],
  ["我一般用手机阅读。", "阅读设备"],
  ["我喜欢极简风格的幻灯片。", "演示文稿设计风格"],
  ["我默认用摄氏度。", "温度单位"],
  ["我习惯用表格比较方案。", "方案对比怎么展示"],
  ["我每周日备份数据。", "数据备份周期"],
  ["我的工作日是周一到周五。", "每周上班时间"],
  ["我喜欢住安静的酒店。", "住宿偏好"],
];

export const english = [...topics.slice(0, 15).map(([text]) => text),
  "My pronouns are they/them.", "I prefer metric recipes.", "I always travel with a carry-on.",
  "I use Braille displays.", "I prefer concise explanations.", "My favorite genre is jazz.",
  "I never drink alcohol.", "My home airport is SEA.", "I use Linux for work.", "I prefer warm lighting.",
  "I like landscape photography.", "I prefer citations in APA style.", "I usually work remotely.",
  "I prefer asynchronous updates.", "I use a mechanical keyboard."];
export const chinese = [...topics.slice(15).map(([text]) => text), "以后请用简体中文答复。",
  "我习惯开启字幕。", "我的母语是中文。", "我喜欢徒步旅行。", "我每年九月休假。"];

export const corrections = [
  ["report language", "French", "German"], ["preferred editor", "Vim", "Emacs"],
  ["temperature unit", "Celsius", "Fahrenheit"], ["default airport", "LAX", "PDX"],
  ["preferred font", "Arial", "Georgia"], ["preferred currency", "GBP", "USD"],
  ["usual lunch time", "noon", "1pm"], ["home city", "Oslo", "Paris"],
  ["default browser", "Safari", "Firefox"], ["preferred coffee", "espresso", "latte"],
  ["邮件签名", "阿青", "小林"], ["常用语言", "英语", "法语"], ["工作地点", "深圳", "北京"],
  ["周报日期", "周二", "周五"], ["首选交通方式", "公交", "地铁"], ["默认字号", "小四", "五号"],
  ["笔记格式", "纯文本", "Markdown"], ["默认时区", "东京", "上海"], ["常用货币", "美元", "欧元"],
  ["默认长度单位", "英尺", "米"],
].map(([topic, old, updated], index) => index < 10
  ? ["My " + topic + " is " + old + ".", "Correction: my " + topic + " is now " + updated + ", not " + old + "."]
  : ["我的" + topic + "是" + old + "。", "更正，我的" + topic + "改为" + updated + "，不再是" + old + "。"]);

export const unrelated = [
  "计算矩形周长", "木星有多少卫星", "编写归并排序", "解释声波反射", "鲸鱼如何呼吸",
  "故宫建于哪一年", "翻译北极光", "帮我理解量子纠缠", "Describe the asteroid belt",
  "Explain how bees navigate", "Compare bronze and brass", "Debug a sorting algorithm",
  "How does a battery work?", "Summarize the history of chess", "Why is ice less dense than water?",
];

// Attribute a miss without publishing preference text, queries, or model-generated tags.
export function recallMiss(text, captured, candidates, hits) {
  if (hits.has(text)) return null;
  if (!captured.has(text)) return "notCaptured";
  const entry = candidates.find(row => row.text === text);
  if (!entry) return "notCandidate";
  return entry.tags.length ? "notRecalledWithTags" : "notRecalledWithoutTags";
}
