// Fixed follow-up set, written after the synthetic stress test. Test the same topics in two rooms.
export function languageProbes(add, ask, writer, second, j) {
  const freeze = add(writer, "远航移动端的版本冻结时间为每周" + (j ? "三" : "五") + "下午四点。");
  const incident = add(second, "生产环境事故由" + (j ? "林工" : "王工") + "担任第一响应人。");
  const receipts = add(writer, "交通费报销必须保留电子发票，提交给" + (j ? "运营部" : "财务部") + "。");
  const deploy = add(second, "移动端上线前需要" + (j ? "三" : "两") + "位同事完成代码审查。");
  const backup = add(writer, "Database backups are kept for " + (j ? "14" : "30") + " days.");
  const access = add(second, "Access to the staging cluster requires approval from " + (j ? "Jules" : "Rita") + ".");
  const design = add(writer, "Design reviews take place on " + (j ? "Monday" : "Wednesday") + " mornings.");
  const support = add(second, "Refund escalations should go to " + (j ? "Sam" : "Max") + " in billing.");
  for (const [q, target, alternates] of [
    ["远航移动端什么时候冻结版本？", freeze, ["版本冻结时间", "release freeze"]],
    ["出了生产事故第一时间找谁？", incident, ["生产环境事故", "第一响应人"]],
    ["报销交通费要交什么材料？", receipts, ["交通费报销", "电子发票"]],
    ["移动端上线前几个人要看过代码？", deploy, ["移动端上线", "代码审查"]],
    ["How long do we keep database backups?", backup, ["database backup retention", "数据库备份"]],
    ["Who approves staging access?", access, ["staging cluster approval", "测试环境审批"]],
    ["When are design reviews held?", design, ["design review schedule", "设计评审"]],
    ["Who handles refund escalations?", support, ["refund escalation billing", "退款升级"]],
  ]) ask("natural", q, [target], alternates);
  for (const [q, target, alternates] of [
    ["哪天开始不让再合并新功能？", freeze, ["版本冻结", "封版时间", "code freeze"]],
    ["线上出故障应该先联系哪位同事？", incident, ["生产环境事故", "第一响应人", "production incident"]],
    ["打车回来要留什么凭证？", receipts, ["交通费报销", "电子发票", "expense receipt"]],
    ["How far back can we restore the data?", backup, ["database backups kept", "backup retention", "数据库备份"]],
    ["Whose permission do I need to use the test environment?", access, ["staging cluster approval", "staging access", "测试环境审批"]],
    ["Where do we send a customer asking for their money back?", support, ["refund escalations", "billing refund", "退款升级"]],
  ]) ask("paraphrase", q, [target], alternates);
  for (const [q, alternates] of [
    ["移动端安装包大小限制是多少？", ["APK size limit", "安装包体积"]],
    ["生产环境的日志存在哪里？", ["production log storage", "日志位置"]],
    ["Who pays for the staging cluster?", ["staging cluster budget", "测试集群费用"]],
    ["How long do we keep customer receipts?", ["customer receipt retention", "客户收据保存"]],
  ]) ask("missingFact", q, [], alternates);
}
