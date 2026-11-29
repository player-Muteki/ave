/** Route explicit people-removal requests locally. Other intents stay with the planner. */
export function isPeopleRemovalIntent(instruction: string): boolean {
  const text = instruction.normalize("NFKC").trim();
  const action = "(?:去掉|去除|移除|删掉|删除|抹掉|消除)";
  const person = "(?:路人|行人|背景人物|背景里的人|背景中的人|背景的人|旁观者|人群)";
  const direct = new RegExp(`${action}[^，。；！？、,;.!?]{0,32}${person}`);
  const objectFirst = new RegExp(`${person}(?:都|全部|给我|帮我|也|一起|\\s){0,8}${action}`);
  const english = /\b(?:remove|erase|delete)\s+(?:(?:the|a|all|those|unwanted|background)\s+){0,4}(?:bystanders?|passersby|passers-by|pedestrians?|people in the background|background people)\b/i;
  return text.split(/[，。；！？、,;.!?\n]+/).some(clause => {
    const chineseNegative = new RegExp(`(?:不要|别|无需|不想|不用|能否不)[^，。；！？、,;.!?]{0,40}${action}`);
    if (chineseNegative.test(clause) || /\b(?:do not|don't|never|without|not to)\s+(?:remove|erase|delete)\b/i.test(clause)) {
      return false;
    }
    return direct.test(clause) || objectFirst.test(clause) || english.test(clause);
  });
}
