import re  # 匹配注释中的汉字
import sys  # 将缺失位置写到标准错误
import tokenize  # 只识别真正的注释，排除字符串内的井号
from pathlib import Path  # 从脚本位置定位项目根目录

ROOT = Path(__file__).resolve().parents[1]  # 不依赖运行脚本时的工作目录
HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af]")  # 常用汉字和扩展区


def main() -> int:  # 逐文件核对全部非空物理行
    missing = total = 0  # 统计漏注行和检查行数
    for folder in ("mini_harness", "tests", "scripts"):  # 只检查项目自有源码、测试和脚本
        for path in sorted((ROOT / folder).rglob("*.py")):  # 固定顺序方便定位问题
            with tokenize.open(path) as source:  # 按 Python 源文件声明解码并统一换行
                annotated = {  # 记录真正带有中文注释的行号
                    token.start[0]  # 行号从一开始
                    for token in tokenize.generate_tokens(source.readline)  # 按词法区分注释和字符串
                    if token.type == tokenize.COMMENT and HAN.search(token.string)  # 正文里的中文不算注释
                }  # 当前文件的有效注释行
                source.seek(0)  # 回到开头逐行核对，包括单独的右括号
                for number, line in enumerate(source, 1):  # 与编辑器行号保持一致
                    if not line.strip():  # 跳过空白分隔行
                        continue  # 不计入检查总数
                    total += 1  # 累计非空行
                    if number not in annotated:  # 一次列出全部缺失位置
                        print(f"{path.relative_to(ROOT)}:{number} 缺少中文注释", file=sys.stderr)  # 输出相对路径和行号
                        missing += 1  # 保留错误数量
    print(f"共检查 {total} 个非空行，{missing} 行缺少中文注释")  # 汇总检查结果
    return int(missing > 0)  # 发现漏注时返回非零退出码


if __name__ == "__main__":  # 仅直接运行时执行检查
    for output in (sys.stdout, sys.stderr):  # 支持 Windows 管道捕获中文
        if not output.isatty():  # 不更改终端的原生编码
            output.reconfigure(encoding="utf-8")  # 将重定向的中文输出编码为 UTF-8
    sys.exit(main())  # 让自动化流程获取检查结果
