---
title: 'JavaScript 底层执行机制：编译、执行上下文、作用域链与预解析'
description: '梳理 JavaScript 从词法/语法分析到执行上下文栈、VO/AO、作用域链和变量提升的完整链路，配上手动模拟执行栈的代码和几道经典预解析练习。'
pubDate: '2024-03-18 01:51:00'
tags: ["前端", "JavaScript"]
categories: ["前端"]
---

平时总说 JavaScript 是“解释型语言”，其实不太准确——现代 JS 引擎（像 V8）在真正跑代码之前，一样会走一遍极快的编译流程，并在运行时做即时编译（JIT）优化，只是不会像 C++ 那样提前产出可移植的二进制文件。

把从源码解析到执行栈、作用域链、预解析这几块串起来看，平时遇到闭包、`undefined` 和函数覆盖问题时心里就会有底得多。

## 编译流程：代码跑起来之前发生了什么

以最简单的 `var a = 2;` 为例，引擎拿到源码后会快速过三步：

1. **词法分析（Tokenizing / Lexing）**：把字符流切成有意义的词法单元（token），比如 `var`、`a`、`=`、`2`、`;`。
2. **语法分析（Parsing）**：把 token 流组装成抽象语法树（AST），比如顶层是 `VariableDeclaration`，下面挂着标识符 `a` 和字面量 `2`。
3. **代码生成**：把 AST 转成可执行字节码/机器码，在真正执行时分配内存并把 `2` 存进 `a`。

## 原型与原型链速记

在聊执行上下文之前，先顺手把对象查找的另一条链（原型链）的几个核心关系放一张图备查：

![原型链关系图](./images/js-compile-scope/3c041e-2.png)

记住几条不变量就够了：构造函数用 `prototype` 指向实例原型，实例用 `__proto__` 指回这个原型，原型用 `constructor` 指回构造函数；所有函数本身都是 `Function` 的实例，而 `Object.prototype.__proto__ === null` 是整条链的终点。下面这段断言跑一遍就能验证整张图：

```javascript
function Person() {}
Person.prototype.name = "Junsen";

const person = new Person();

console.log(person.name);                                   // "Junsen"
console.log(person.__proto__ === Person.prototype);         // true
console.log(Person === Person.prototype.constructor);       // true
console.log(Person.__proto__ === Function.prototype);       // true
console.log(Person.prototype.__proto__ === Object.prototype); // true
console.log(Function.prototype.constructor === Function);   // true
console.log(Function.__proto__ === Function.prototype);     // true
console.log(Function.prototype.__proto__ === Object.prototype); // true
console.log(Object.__proto__ === Function.prototype);       // true
console.log(Object.prototype.constructor === Object);       // true
console.log(Object.prototype.__proto__ === null);           // true
```

## 执行上下文与调用栈（ECS）

JS 里的可执行代码分三类：全局代码、函数代码和 `eval` 代码（`eval` 既影响优化又有安全隐患，生产尽量别碰）。

每当进入一段可执行代码，引擎就会建一个**执行上下文（Execution Context）**压进**执行上下文栈（Execution Context Stack）**，执行完再出栈——典型的先进后出（LIFO）。里面装着当前环境需要的变量对象、作用域链和 `this`。

看两道非常经典的对比题，直观感受一下调用栈和词法作用域的区别：

```javascript
// Case 1：在内部直接调用 f()
var scope = "global scope";
function checkscope() {
  var scope = "local scope";
  function f() {
    return scope;
  }
  return f();
}
checkscope(); // "local scope"

// Case 2：把函数 f 返回出去，在外部调用
var scope = "global scope";
function checkscope2() {
  var scope = "local scope";
  function f() {
    return scope;
  }
  return f;
}
checkscope2()(); // 依然是 "local scope"
```

两段代码返回值一样，但调用栈的变化完全不同：

- **Case 1**：入栈顺序是 `Global → checkscope → f`，出栈顺序是 `f → checkscope → Global`。
- **Case 2**：入栈 `Global → checkscope`，接着 `checkscope` 返回 `f` 并**先出栈**，之后外部调用 `f()` 时 `f` 才重新入栈、执行完出栈。

`checkscope` 都已经出栈了，`f()` 为什么还能拿到 `"local scope"`？因为 JS 用的是**词法作用域（静态作用域）**——函数能访问哪些外部变量，在它**定义**的那一刻就已经写死在作用域链里了，而不是看它在哪被调用。这也是闭包的由来。

用一小段代码就能把调用栈和作用域链的压栈过程模拟出来：

```javascript
class ExecutionContext {
  constructor(name) {
    this.name = name;
    this.variableObject = {};
    this.scopeChain = [];
    this.thisValue = undefined;
  }
}

class ExecutionContextStack {
  constructor() {
    this.stack = [];
  }

  push(context) {
    if (this.stack.length > 0) {
      context.scopeChain = [
        ...this.stack[this.stack.length - 1].scopeChain,
        context.variableObject,
      ];
    } else {
      context.scopeChain = [context.variableObject];
    }
    this.stack.push(context);
  }

  pop() {
    return this.stack.pop();
  }

  peek() {
    return this.stack[this.stack.length - 1];
  }
}
```

## 变量对象（VO / AO）与作用域链

老版本 ECMAScript 规范里把执行上下文存变量的地方叫 VO（变量对象）和 AO（活动对象），其实说的是同一个东西在不同阶段的状态：

- **进入执行上下文（创建阶段）**：先把形参、`arguments`、函数声明（指向函数引用，同名直接覆盖）、`var` 声明（初始为 `undefined`，同名**不会**覆盖已有的形参或函数声明）登记进来，此时还不执行赋值。
- **代码执行阶段**：逐行跑代码，按赋值语句改写对应属性的值。

以这个函数为例：

```javascript
function foo(a) {
  var b = 2;
  function c() {}
  var d = function() {};
  b = 3;
}
foo(1);
```

刚进入 `foo(1)` 时，AO 长这样：

```javascript
AO = {
  arguments: { 0: 1, length: 1 },
  a: 1,
  b: undefined,
  c: /* reference to function c(){} */,
  d: undefined,
};
```

等到函数体执行完毕，`b` 更新为 `3`，`d` 指向函数表达式。

查找变量时，引擎顺着当前作用域链从内往外找，就近命中，一路查到全局作用域还找不到就抛 `ReferenceError`。注意 ES6 之后 `let` / `const` 引入了块级作用域（`{}` 内生效），而 `var` 依然只认函数边界和全局边界。

```javascript
var x = "global";

function fn1() {
  var x = "outer";
  function fn2() {
    console.log(x); // "outer"：沿词法作用域链先命中 fn1 里的 x
  }
  fn2();
}

fn1();
```

## 预解析（Hoisting）与 4 道自测题

理解了上面“先登记声明、再逐行赋值”的两阶段过程，预解析（变量提升）的规则就完全顺理成章了：

- `var` 声明和函数声明会被提前登记，但 `var` 赋值留在原地；
- `let` / `const` 存在暂时性死区（TDZ），声明前访问直接报错；
- 同名时**函数声明优先级高于 `var` 变量声明**，但执行到赋值语句时变量赋值会再覆盖回去。

最后留 4 道经典小练习自测（注释里是等价展开后的执行顺序）：

### 练习 1：`var` 遮蔽外部同名变量

```javascript
var num = 123;
fun();
function fun() {
  console.log(num); // undefined（局部 var num 提升了，遮蔽了外层的 123）
  var num = 456;
}
```

### 练习 2：`var` 提升 vs `let` 暂时性死区

```javascript
var a = 666;
test();
function test() {
  var b = 777;
  console.log(a); // undefined
  console.log(b); // 777
  console.log(c); // ReferenceError: Cannot access 'c' before initialization
  var a = 888;
  let c = 999;
}
```

### 练习 3：块里的函数声明（历史遗留坑）

```javascript
if (true) {
  function demo() {
    console.log('demo() 1');
  }
} else {
  function demo() {
    console.log('demo() 2');
  }
}
demo();
// 现代浏览器按块级作用域语义输出 demo() 1；
// 老旧浏览器（如 IE11 以下）不认块级函数，两个都提升到全局后被第二个覆盖，会输出 demo() 2。
// 平时直接用函数表达式（const demo = ...）避开这种歧义。
```

### 练习 4：函数声明与同名 `var`

```javascript
console.log(value); // [Function: value]（创建阶段函数声明优先）
var value = 123;
function value() {
  console.log('fn value');
}
console.log(value); // 123（执行到赋值语句后被覆盖）
```
