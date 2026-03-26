语言设计目标与实现原则文档

1. 项目定位

这是一门面向文字叙事游戏的语言与平台。

它包含三部分：
• 作者源码语言
• 编译前端与宏系统
• 运行时 VM 与工具链

源码表面语法使用 XML。
嵌入计算层使用 Rhai 方言。
编译器、VM、工具链使用 TypeScript 实现。

这门语言的目标不是做通用编程语言，也不是复刻 Lisp。
它的目标是：
• 用严格结构化源码表达叙事流程
• 用完整 AST 宏系统扩展语法
• 用统一编译模型和统一运行模型支撑大型项目
• 对作者、工具链、LLM agent 都友好

⸻

2. 总目标

2.1 核心目标

这门语言必须同时满足：

1. 顺序叙事自然
   作者写的是顺序 script，不是 step graph，不是手写状态机。

2. 数据处理足够强
   要能自然表达：
   • 变量
   • 局部绑定
   • 条件
   • 循环
   • 函数调用
   • 列表与映射
   • 文本插值
   • 编译期元信息

3. 宏系统足够强
   高级能力优先靠宏，不靠扩大核心语法。

4. 运行可保存、可恢复
   存档恢复是运行模型的一部分，不是宿主层补丁。

5. 模块化支持大项目
   支持：
   • 多 module
   • 子 module
   • function
   • macro
   • script
   • alias / import / require / use
   • 模板复用
   • hook / contract / behaviour 风格约束

6. 对 LLM agent 友好
   必须做到：
   • 结构严格
   • 规则稳定
   • 写法统一
   • 显式优先
   • formatter 输出稳定
   • lint 直接指出问题
   • 宏展开可见
   • 错误定位直接

⸻

3. 方法论约束

3.1 方案来源约束

在实现方案设计中，尤其是编写实现文档时，优先从 Elixir 的真实实现方式 和 真实前端模型 中找答案，不临时拍脑袋。

适用范围：
• 宏系统
• quote / unquote
• 编译环境
• hygiene
• alias / import / require / use
• 模块系统
• expand 流程
• validate 流程
• REPL 设计
• session env 设计

3.2 方案优先级

方案取舍顺序固定为：1. 最贴近 Elixir 实际方案的优先 2. 不给其他层面实现带来负担的优先 3. 不造成未来不可逆负担的优先 4. 实现最简单的优先 5. 让代码库更干净优雅的优先

⸻

4. 路线选择

4.1 语言路线

这门语言走的是：

Elixir 式 quoted AST + macro system 路线

不是：

Lisp 式源码天然 homoiconic 路线

原因很简单：
• XML 已经被选为 surface syntax
• XML 不可能天然等于 list/cons 源码
• 所以不能再把 “Lisp 式源码即数据” 当目标

真正的“代码即数据”由 QAST 承担，不由 XML 承担。

4.2 设计边界

本语言追求的是：
• surface 可变
• canonical AST 不变
• 宏是 AST -> AST
• runtime 很薄

⸻

5. 总体设计原则

5.1 源码层极简

作者源码层必须：
• 短
• 直
• 少噪音
• 少例外

规则：
• script 子节点天然顺序执行
• 一个能力尽量只保留一种主写法
• 高级语法靠标准库宏，不扩核心
• XML 只是源码皮肤

5.2 核心必须很小

核心语义只保留不可再糖化的最小闭包。
其他能力尽量下沉到：
• kernel 宏库
• 标准库模板
• compile-time 属性系统
• 宏展开

5.3 运行时继续变薄

runtime 只负责：
• 最小流程控制
• 值与绑定
• text / input 事件
• call / goto / return / end
• 存档恢复

高层能力如：
• choice
• options
• if-else
• 模板继承式复用
• narrative DSL

都应放在宏层。

5.4 compile/runtime 共用同一个语义内核

这是硬约束。

不能有两套语义。
不能有 compile 版 if 和 runtime 版 if。
不能有 compile 版解释器和 runtime 版解释器各自演化。

必须只有：

一个 evaluator core

差别只在：
• 当前 phase
• 当前 context
• 当前可见绑定
• 当前允许 side effect

⸻

6. 统一核心模型

这部分是整个语言成功与否的生死线。

6.1 只能有一个 canonical AST

不能同时长期存在多套核心表示。
必须只有一套 canonical quoted representation。

这套表示就是：

QAST

所有宏系统、quote/unquote、运行时 AST 值，都认这一套。

6.2 只能有一个 canonical Value

不能存在：
• compile-time value 一套
• macro value 一套
• runtime value 一套
• bridge value 一套

必须统一成一套 Value 模型。

其中 AST 也是一种 Value：

Value =
Null
Bool
Int
Float
String
List
Map
FunctionRef
ScriptRef
Ast

6.3 只能有一个 canonical Env

不能 compile env 一套奇怪对象，macro env 一套奇怪对象，runtime env 另一套完全不同概念。

必须统一成一套环境模型，按 phase 提供不同上下文。

6.4 只能有一个 evaluator core

不能：
• compile_ast_interpreter 一套
• runtime_ast_interpreter 一套
• 宏系统又偷偷自带另一套求值器

必须是：

eval(node, ctx, env) -> result

同一个语义内核。

⸻

7. 文件模型

7.1 一个源码文件可以有多个顶层 <module>

文件不是语言节点。
文件只是源码容器。

7.2 文件顶层允许的项

允许：
• module
• attr
• temp
• code
• if
• while
• break
• continue
• group
• alias
• import
• require
• use

不允许：
• text
• input
• call
• goto
• return
• end

7.3 文件顶层是 compile block

文件顶层 item 按源码顺序执行。
它是 compile-time lexical environment，不是 runtime script environment。

7.4 文件顶层作用域规则
• 顶层 alias/import/require/use/attr 对后续顶层 item 可见
• 顶层 attr 对后续 module 可见
• 顶层 temp 不自动进入后续 module 体

⸻

8. 核心源码模型

8.1 module

module 是：
• 命名空间
• 编译单元
• 宏作用域单位
• function / macro / script 的组织边界

支持子 module。

8.2 script

script 是 runtime 流程单元。

特征：
• 顺序执行
• 可输出 text
• 可等待 input
• 可 call
• 可 goto
• 可 return
• 可 end

8.3 function

function 是普通函数。

职责：
• 计算
• 值变换
• 字符串处理
• 编译期辅助逻辑
• 运行期纯逻辑
• AST 辅助构造

8.4 macro

macro 是 compile-phase AST transformer。

职责：
• 接收 AST / 值
• 在 compile VM 中执行
• 返回 AST

**using** 必须是 macro。

⸻

9. 节点集合

9.1 文件顶层允许
• module
• attr
• temp
• code
• if
• while
• break
• continue
• group
• alias
• import
• require
• use

9.2 module 下允许
• module
• alias
• import
• require
• use
• attr
• var
• function
• macro
• script
• compile block 节点

9.3 compile block 节点
• temp
• code
• if
• while
• break
• continue
• group

9.4 script 下允许
• temp
• text
• code
• if
• while
• break
• continue
• input
• call
• goto
• return
• end
• group

⸻

10. compile block 与 script block

10.1 compile block 出现位置

compile block 出现在：1. 文件顶层 2. module 内、script 外 3. macro 内、quote 外

10.2 script block

script block 是 runtime block。

它在 compile block 的通用控制节点基础上，再加：
• text
• input
• call
• goto
• return
• end

10.3 temp 的双相语义

temp 是通用局部绑定。
• compile temp：属于 compile frame，不进存档
• runtime temp：属于 script frame，进存档

⸻

11. 数据模型与类型系统

11.1 核心类型
• null
• bool
• int
• float
• string
• list<T>
• map<K,V>
• function
• script
• ast

11.2 运行时可持久化值

MVP 阶段允许进入 runtime var/temp 并进入存档的值只限：
• null
• bool
• int
• float
• string
• list
• map

MVP 阶段不允许：
• function
• script
• ast

进入 runtime 状态和存档。

11.3 var

var 是 module 级 runtime 全局变量。

11.4 attr

统一使用 <attr>，不使用 <const>。

attr 只允许出现在：
• 文件顶层
• module 下

不允许出现在 script 下。

mode="inline"
编译期读取后内联替换，之后消失。

mode="persist"
编译后保留为模块元数据，可反射读取，不进入普通 runtime 状态。

mode="compile"
作为编译期状态 / 注册表 / 缓存，编译结束消失。

11.5 attr 与 temp 的区别
• temp = block 局部过程状态
• attr = file/module 级编译属性

11.6 引用字面量

function 字面量

#m.foo

script 字面量

@m.s1

⸻

12. 名称解析与合法性检查

12.1 名字空间分离

至少分三类：1. 值名字空间：temp、args、可见 attr、var 2. 可调用名字空间：function、imported function、macro 3. 模块/远程引用名字空间：module、alias、#m.f、@m.s

12.2 值查找顺序 1. 最近作用域 temp 2. function/macro args 3. 最近可见 attr 4. 当前 module var

12.3 可调用查找顺序 1. 当前 module 本地 function 2. 当前作用域 imported function 3. 远程 function #m.f

12.4 模块名查找顺序 1. 词法 alias 2. 绝对 module 名

12.5 两阶段解析

第一阶段：词法绑定
• 解析 temp
• 解析 args
• 解析 attr
• 解析 var
• 注册本地 function/macro
• 记录 alias/import/require

第二阶段：远程合法性检查
• 校验 #m.f
• 校验 @m.s
• 校验 use 目标
• 校验宏目标
• 校验 hook / behaviour contract

12.6 普通远程引用 vs 编译期强依赖

普通远程 function/script 引用允许先引用后定义。
它们在 parse/expand 阶段只记录符号引用，在 validate 阶段检查。

这些必须立即 resolve：
• use 目标
• 宏调用目标
• 编译期反射依赖
• 需要编译期模块信息的操作

⸻

13. 代码层

13.1 code

code 是 Rhai 方言代码块。

用于：
• 变量读写
• 计算
• 函数调用
• 条件求值
• AST 操作
• 宏辅助逻辑
• input 结果变换
• 文本插值表达式

13.2 显式变量声明

原则：尽量显式声明代码引用变量。

适用位置：
• code
• if when
• while when
• return code
• function
• macro
• text 插值

13.3 normalize 规则

代码层只做三个表面替换：
• LT -> <
• LTE -> <=
• AND -> &&

其余符号直接正常写。

13.4 字符串书写规则

属性里的代码字符串
• 外层 XML 属性永远双引号
• 属性里的代码字符串优先单引号
• 进入代码求值器前统一转成双引号字符串
• 永远不用 Rhai char
• 语言层禁用 char

标签体内容如果本身表达字符串字面量
默认最外层使用双引号。

例如：

<text>"hello"</text>

只有当内容本身需要容纳双引号时，才允许外层改用单引号。

⸻

14. 文本输出

14.1 text

text 是核心输出节点。

14.2 tag

tag 是宿主解释的元信息。

语言不解释业务含义，宿主解释。

规则：
• 空 text 合法
• tag 是原样字符串
• text 不自动 trim
• 纯空白 text 合法

14.3 插值语法

统一使用 ${...}。

插值内部保存为 CodeChunk，不是更深的 code AST。

⸻

15. 输入模型

15.1 核心只支持文本输入

<input bind="player_name" prompt="Name:"/>

15.2 输入变换

<input bind="age" prompt="Age:" as="raw">
  raw.to_int()
</input>

15.3 失败语义

input body 失败直接抛 runtime error。
重试交给宏或宿主。

⸻

16. 控制流

16.1 script 顺序执行

子节点天然顺序执行。

16.2 if

核心只有单分支 if。

16.3 while

支持 break / continue。

16.4 call

调用另一个 script，保留调用栈。

16.5 goto

清空当前 script stack，跳到新 script。

16.6 return

从当前 script 返回。

16.7 end

结束整个程序。

⸻

17. 模块系统

17.1 alias

名称缩写。

17.2 import

只导入 function 到代码作用域。

17.3 require

启用宏模块。

17.4 use

use 按 Elixir 主模型实现：

# use M, opts

require M
M.**using**(opts)

其中：
• M.**using** 必须是 macro
• 在 compile VM 中执行
• 返回 AST
• 返回 AST 注入当前位置

17.5 use 冲突规则
• 本地定义永远优先于 use 注入定义
• 两个 use 注入同名定义且本地未覆盖，直接编译错误
• 不做后者覆盖前者
• use 展开顺序按源码顺序

17.6 **MODULE** 与 **CALLER**

**MODULE**
当前定义/展开所在模块。

**CALLER**
宏调用点的编译期环境，只在 macro 中可见，只读。

用途：
• use / **using**
• 宏按调用点环境展开
• 宏错误定位到调用点
• 展开时读取当前 alias/import/require

⸻

18. Behaviour / 合约

长期建议加入：
• <behaviour module="..."/>
• <callback .../>
• <script-callback .../>

MVP 可先由 use 模板返回 hook contract 实现。

其本质是：
• compile-time contract
• validate pass 检查
• 不是 runtime 继承

⸻

19. AST、QAST 与代码即数据

19.1 XML 不是代码即数据

真正的代码即数据由 QAST 承担。

19.2 三层树

CST
接近原始 XML。

QAST
真正的一等 AST 数据结构。

Typed View
校验与 lowering 时的强类型视图。

19.3 QAST 节点模型

Node {
head: Symbol,
attrs: Map<Symbol, AttrValue>,
children: Vec<NodeId>,
meta: Meta
}

19.4 VM 的 Value 必须有 Ast

AST 是一等值。

19.5 运行期认识 QAST

运行期必须能：
• 持有 AST
• 读 AST
• 构造 AST
• 变换 AST
• 返回 AST

但不自动：
• 把 AST 当 script 执行
• 自动重进宏展开
• 自动 lower 到 IR

19.6 CodeChunk

当前版本不做 Rhai 内部 AST。

以下都视为 CodeChunk 叶子：
• <code>...</code>
• when="..."
• return code="..."
• ${...}

⸻

20. 宏系统

20.1 核心原则

宏展开结果必须始终是 QAST。
在 expand 完成前，禁止降到 IR 或任何不可再展开形式。

20.2 宏世界只认 QAST

流水线必须是：

parse -> QAST -> expand -> QAST -> expand -> ... -> normalize -> IR

20.3 macro 的本质

macro = compile-phase AST transformer
• 输入 AST / 值
• 输出 AST
• 输出进入同一个 expand 循环
• 直到 fixpoint

20.4 <quote> / <unquote>

<quote>
把 XML 子树变成 AST 值。

<unquote>
只允许出现在 <quote> 内。
把 AST 或 escape 后的 literal 插入 quoted AST。

MVP 规则：
• 只允许在 <quote> 内
• 只支持单节点 / 子树插入
• 不做属性级 unquote
• 不做 unquote_splicing

20.5 escape

把普通值转成 AST literal。

20.6 hygiene

按 Elixir 思路做：

局部变量 identity 应是类似：

(name, context, counter)

只覆盖：
• temp
• 宏内部局部绑定
• function/macro 参数
• options as="item" 这类局部名

不覆盖：
• module 名
• script 名
• #m.f
• @m.s

20.7 alias/import/require 在 expand 中处理

它们属于 compile-time directive：
• 只改 compile env
• 不进 runtime
• 不进 normalized AST
• 不进 IR

20.8 use 不是 runtime 特性

use 是 compile-time expand 机制。
效果来自标准库或用户库里的 **using** 宏。

⸻

21. choice / option / options 方案

21.1 choice 不是核心节点

choice 由标准库宏实现。

21.2 主写法：分支块式

<choice prompt="> ">
  <option text="Go to the tavern">
    <goto script="@Game.Tavern.enter"/>
  </option>

  <option text="Leave">
    <text>You leave.</text>
  </option>
</choice>

21.3 动态数量 option

支持与普通 option 并列的动态批量语法：

<choice prompt="> ">
  <option text="Leave">
    <text>You leave.</text>
  </option>

  <options from="build_shop_options()" as="item" text="item.name">
    <code vars="selected_item,item">
      selected_item = item;
    </code>
    <goto script="@Shop.buy_item"/>
  </options>
</choice>

规则：
• option = 一个静态分支
• options = 一组运行时动态分支
• from 返回 list
• as 绑定当前元素
• text 是每个动态选项的显示表达式
• 静态和动态选项按源码顺序统一编号

21.4 展开目标

统一展开成核心节点：
• 前置空 text tag="autosave"
• 菜单 text
• input
• if
• while
• code
• goto/call/return/end

⸻

22. Compile VM 与 Runtime VM

22.1 只能有一个 evaluator core

这是硬约束。

不能有：
• compile 版 if
• runtime 版 if
• compile 版 while
• runtime 版 while
• compile AST interpreter
• runtime AST interpreter

必须只有：

一个语义内核

22.2 正确实现形态
• 一个 evaluator core
• compile/runtime 两个薄入口
• 差别只在：
• ctx.phase
• ctx.capabilities
• ctx.handlers

22.3 compile block 返回值

compile block 采用“最后值”语义，但只在这些地方有意义：
• function body
• macro body
• input body
• compile helper block

规则：
• code 的最后值是 block 值
• if 的值是分支最后值
• while 的值是 null
• break/continue 只做控制流
• file/module body 的最终值忽略

22.4 group 的值语义
• compile block 里：最后值语义
• runtime script 里：只是顺序容器，不暴露值语义

⸻

23. 编译流程

标准流程：

XML source
-> parse CST
-> lower to QAST
-> preprocess file/module bodies
-> expand pass:

- alias/import/require
- use
- macros
  -> expanded AST
  -> semantic validation
  -> inline attrs 内联
  -> compile attrs 清除
  -> normalize
  -> core IR

第一优先级产物是稳定的中间结构：
• parsed AST
• expanded AST
• normalized AST
• core IR

⸻

24. normalized AST 保证

进入 normalized AST 后，必须满足：
• 没有 attr mode="inline"
• 没有 attr mode="compile"
• 没有 alias
• 没有 import
• 没有 require
• 没有 use
• 没有语法糖宏节点
• 所有名字已 resolve
• text 已拆成文本段和插值段
• 只剩核心节点
• 可直接 lowering 到 IR

attr mode="persist" 以模块元数据形式保留。

⸻

25. Core IR

25.1 定位

core IR 是内部结构，用于：
• 运行
• 校验
• 序列化
• 日志
• 存档

25.2 形态

core IR 采用线性指令流。
每个 script 编译成一段线性指令序列。

25.3 pc

pc 始终指向下一条待执行指令。

规则：
• 节点执行成功后，先提交副作用，再推进 pc
• text tag='autosave' 也是如此
• input 等待不单独进存档状态字段

⸻

26. 存档与恢复

26.1 当前策略

当前版本采用最简存档策略。
宿主不存独立 payload。

26.2 存档内容

存：
• script_id
• pc
• stack
• globals
• temps
• rng_state

不存：
• waiting
• input_context
• host payload

26.3 自动存档触发

自动存档只靠宏插入的前置空 text：

<text tag="autosave"></text>

只在：
• choice 宏
• 未来输入类宏

里使用。

26.4 保存时机

规则：1. 执行空 text tag='autosave' 2. VM 提交结果 3. pc 已前进到后续 input 4. 宿主此时调用 save API

26.5 兼容策略

当前版本不额外设计复杂兼容机制。
兼容问题暂不展开。

⸻

27. 运行事件与宿主接口

runtime VM 对宿主暴露的核心事件极简：

Text { text, tag }
Input { prompt }
End

宿主负责：
• 渲染 text
• 解释 tag
• 收集 input
• 响应 autosave tag 调 save API

⸻

28. REPL 原则

28.1 REPL 不等于 compile -> artifact -> run

REPL 的本质不是先产出 artifact 再执行。
REPL 走的是：

snippet
-> parse
-> QAST
-> expand
-> normalize
-> eval in session env
-> value + updated session

28.2 正常构建路径

正常构建走：

file(s)
-> parse
-> QAST
-> expand
-> validate
-> normalize
-> IR
-> run/package

28.3 REPL 设计目标

REPL 只是在 session env 上做解释执行。
不是另一套语言。
不是另一套语义。

⸻

29. 校验、日志、调试

29.1 lint

至少检查：
• XML 结构合法性
• 非法节点位置
• 非法属性
• 未声明变量引用
• 未定义 module/function/macro/script
• alias/import/require/use 解析错误
• 宏展开后残留非法节点
• 不鼓励手写 group
• 作用域异常
• 不可达代码
• 可疑 goto
• 可疑 end
• code normalize 规范

29.2 错误分级
• syntax error
• compile error
• runtime error
• lint warning
• style hint

29.3 错误风格

错误必须：
• 短
• 直
• 准
• 一条主错误只说一个问题
• 指回源码位置
• 带展开链
• 给最小修复方向

29.4 调试方式

不做重型专用调试器。
主要靠：
• 编译日志
• 运行日志
• 宏展开查看
• 中间结构查看
• text tag 输出

⸻

30. fmt 与 REPL

30.1 fmt

formatter 必须：
• 稳定
• 单一风格
• 对人和 agent 可预测
• 减少无意义 diff

30.2 REPL

必须提供轻量 REPL，体验接近 iex。

至少支持：
• 加载源码文件 / 模块
• 执行 compile-phase code
• 执行 runtime code
• 运行 script
• 查看当前变量
• 查看 AST
• 查看 expanded AST
• 查看 normalized AST
• 查看 core IR
• 输入继续运行
• 输入 end 结束程序

⸻

31. LLM Agent 友好要求

必须满足：
• 源码结构严格
• 核心节点集合小
• 节点含义稳定
• 变量引用显式优先
• text 插值统一
• 宏展开可见
• formatter 输出稳定
• 错误直接
• lint 直接指出问题
• choice 等高层能力不污染核心
• AST 结构统一、可遍历、可变换

⸻

32. 最终定义

这门语言的最终形态应当是：

一个面向文字叙事游戏的 XML DSL 平台：源码严格结构化，script 天然顺序执行，text 与 input 构成运行核心，code 提供强计算能力，编译层尽量贴近 Elixir 的 AST / quote / macro / module / use 模型，宏系统完整但只做结构 AST 变换，编译期与运行期共享同一个语义内核，并且整体设计对人和 LLM agent 都友好。
