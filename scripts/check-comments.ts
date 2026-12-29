import { existsSync, readdirSync, readFileSync } from 'node:fs'; // 只检查项目自己的源码
import { join } from 'node:path'; // 兼容不同系统的目录分隔符

for (const dir of ['src', 'test', 'scripts'].filter(path => existsSync(path))) { // 允许逐章添加目录
  for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) { // 遍历全部子目录
    if (!name.endsWith('.ts')) continue; // 跳过非 TypeScript 文件
    const file = join(dir, name); // 拼出可定位的文件名
    readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, index) => { // 按编辑器行号检查
      if (line.trim() && !/\/\/.*\p{Script=Han}/u.test(line)) { // 非空行须有中文行注释
        console.error(file, index + 1, '缺少中文注释'); // 一次列出所有漏注行
        process.exitCode = 1; // 让自动检查可以阻止提交
      } // 结束当前行检查
    }); // 检查完整个文件
  } // 结束当前目录扫描
} // 完成全部源码检查
