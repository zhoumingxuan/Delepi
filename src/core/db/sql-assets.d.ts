/**
 * .sql 资源模块声明：由 Vite ?raw 导入，构建期把 SQL 正文内联为字符串。
 */
declare module '*.sql?raw' {
  /** SQL 文件正文（按 UTF-8 读取，内容与源文件逐字一致） */
  const sqlText: string;
  export default sqlText;
}
