/**
 * 资格赛办理的 editions 层别名入口。
 * 领域逻辑与档案结算集中在 ../field/qualifiers.js，这里再导出同一套实现，
 * 使按 editions/qualifiers 路径引用的调用方也能拿到全部资格办理接口。
 */
export * from "../field/qualifiers.js";
