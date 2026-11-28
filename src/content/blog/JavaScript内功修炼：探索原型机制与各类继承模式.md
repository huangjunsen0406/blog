---
title: 'JavaScript内功修炼：探索原型机制与各类继承模式'
description: '前端笔记'
pubDate: '2024-04-01 22:48:00'
tags: ["前端", "JavaScript"]
categories: ["前端"]
---

写 JS 久了，经常会碰到对象复用、继承链和 `this` 指向绕晕的情况。ES6 的 `class` 把语法包得很像 Java，但扒开外衣，底层跑的还是原型链和函数上下文那套机制。这篇把对象创建、参数传递、几种继承演进路线，以及 `new`/`call`/`apply`/`bind` 的手写实现集中梳理一遍。

## 一、创建对象的常见方式

平时创建对象不外乎这几种写法，各有各的适用场景，没必要硬背长篇大论，看清区别就行：

```javascript
// 1. 对象字面量：最常用，适合一次性或配置型对象
const junsen = { name: 'junsen', age: 23 };

// 2. Object 构造函数：和字面量等价，写法啰嗦，现在基本不用
const obj = new Object();
obj.name = 'junsen';

// 3. 工厂函数：封装批量创建逻辑，但看不出对象具体类型（instanceof 都是 Object）
function createPerson(name) {
  const o = {};
  o.name = name;
  o.getName = function () {
    console.log(this.name);
  };
  return o;
}
const p1 = createPerson('Junsen');

// 4. 构造函数：能用 instanceof 区分类型；方法挂在 prototype 上可跨实例共享
function Person(name, age) {
  this.name = name;
  this.age = age;
}
Person.prototype.sayHi = function () {
  console.log(`Hi, ${this.name}`);
};
const p2 = new Person('Junsen', 23);

// 5. Object.create()：直接指定原型，传 null 可得到不带 Object.prototype 的纯净字典对象
const dict = Object.create(null);
dict.key1 = 'value1';

// 6. ES6 class：构造函数 + 原型链的语法糖，语义更清晰，原生支持 extends 与 static
class User {
  constructor(name, age) {
    this.name = name;
    this.age = age;
  }
}
const u1 = new User('Junsen', 23);
```

简单对照一下：

| 方式 | 适用场景 | 主要局限 |
| --- | --- | --- |
| 对象字面量 | 单个数据对象、配置项 | 批量创建同类对象时重复代码多 |
| 工厂函数 | 封装创建过程、隐藏内部构造细节 | 无法用 `instanceof` 识别类型，方法默认不共享 |
| 构造函数 + 原型 | ES5 时代批量创建实例、复用方法 | 写法分散，继承样板代码较繁琐 |
| `Object.create()` | 基于已有对象直接继承，或造纯净 Map 字典 | 需要手动挂自身属性 |
| `class`（ES6） | 现代项目里的类与继承 | 本质仍是原型语法糖，底层行为受原型规则约束 |

> 如果把方法直接写在构造函数里的 `this.fn = function () {}`，每 `new` 一个实例都会重新创建一份函数对象；挂到 `Person.prototype` 上才能被所有实例共用。

## 二、函数参数传递：按值传递与共享传递

ECMAScript 里函数参数本质上都是**按值传递**，只不过传递引用类型时，拷贝的「值」是对象在堆内存中的地址引用（习惯上叫**共享传递**）。

基本类型存在栈里，传参时直接拷贝一份值，函数里怎么改形参都不影响外面：

```javascript
let value = 1;
function foo(v) {
  v = 2;
  console.log(v); // 2
}
foo(value);
console.log(value); // 1
```

引用类型的值存在堆里，栈上的变量存的是指向堆的指针。传参时把指针拷贝一份给形参 `o`：

```javascript
// 情况 1：通过指针修改堆里对象的属性 -> 外部受影响
const obj1 = { value: 1 };
function mutate(o) {
  o.value = 2;
  console.log(o.value); // 2
}
mutate(obj1);
console.log(obj1.value); // 2

// 情况 2：给形参重新赋值 -> 只是改了局部变量 o 的指向，不影响外部 obj2
const obj2 = { value: 1 };
function reassign(o) {
  o = 2;
  console.log(o); // 2
}
reassign(obj2);
console.log(obj2.value); // 1
```

情况 1 修改前后，栈与堆的关系长这样：

改变前：

| 栈内存变量 | 栈中存储内容 | 堆内存对象 |
| --- | --- | --- |
| `obj1` | 指针地址 `0x01` | `{ value: 1 }` |
| `o` | 指针地址 `0x01` | `{ value: 1 }` |

改变后：

| 栈内存变量 | 栈中存储内容 | 堆内存对象 |
| --- | --- | --- |
| `obj1` | 指针地址 `0x01` | `{ value: 2 }` |
| `o` | 指针地址 `0x01` | `{ value: 2 }` |

所以记住一点就够了：**改属性会影响原对象，重赋形参变量本身不会。**

## 三、ES5 继承的六种演进模式

在 `class ... extends` 出来之前，社区围绕原型链折腾出了六种经典继承套路。把它们按演进顺序串起来看，就能明白每一种到底是在补前一种的什么坑。

### 1. 原型链继承

直接把父类实例赋给子类的 `prototype`。

```javascript
function Parent() {
  this.name = 'Junsen';
  this.skills = ['唱', '跳', 'rap', '篮球'];
}

Parent.prototype.getName = function () {
  return this.name;
};

function Child() {}
Child.prototype = new Parent();

const child1 = new Child();
console.log(child1.getName()); // Junsen
child1.skills.push('写代码');

const child2 = new Child();
console.log(child1.skills); // ['唱', '跳', 'rap', '篮球', '写代码']
console.log(child2.skills); // ['唱', '跳', 'rap', '篮球', '写代码']
```

问题很直观：**父类实例上的引用类型属性被挂到了子类原型上，所有子类实例共享同一份数组**，改一个全跟着变；而且 `new Child()` 时没法往 `Parent` 传参。

### 2. 借用构造函数（经典继承）

在子类构造函数里直接 `Parent.call(this, ...)`，把父类实例属性各自抄一份到子类实例上。

```javascript
function Parent(name) {
  this.name = name;
  this.skills = ['唱', '跳', 'rap', '篮球'];
}

Parent.prototype.getName = function () {
  return this.name;
};

function Child(name) {
  Parent.call(this, name);
}

const child1 = new Child('Junsen');
child1.skills.push('写代码');

const child2 = new Child('zhangsan');
console.log(child1.skills); // ['唱', '跳', 'rap', '篮球', '写代码']
console.log(child2.skills); // ['唱', '跳', 'rap', '篮球']
```

引用共享和传参问题都解决了，但新问题来了：**压根没连上 `Parent.prototype`**，所以 `child1.getName` 访问不到，只能把方法都塞进构造函数里（每个实例重复创建）。

### 3. 组合继承

把上面两种拼在一起：实例属性靠借用构造函数，原型方法靠原型链。

```javascript
function Parent(name) {
  this.name = name;
  this.skills = ['唱', '跳', 'rap', '篮球'];
}

Parent.prototype.getName = function () {
  return this.name;
};

function Child(name) {
  Parent.call(this, name); // 借用构造器，拿实例属性
}

Child.prototype = new Parent(); // 连上原型链，拿原型方法
Child.prototype.constructor = Child; // 修正 constructor 指向

const child1 = new Child('Junsen');
child1.skills.push('写代码');
console.log(child1.getName()); // Junsen
console.log(child1.skills);    // ['唱', '跳', 'rap', '篮球', '写代码']

const child2 = new Child('zhangsan');
console.log(child2.getName()); // zhangsan
console.log(child2.skills);    // ['唱', '跳', 'rap', '篮球']
```

功能上已经完全可用，唯一瑕疵是**父类构造函数被调用了两次**——一次在 `new Parent()`，一次在 `Parent.call(this)`，导致 `Child.prototype` 上多了一套多余的父类实例属性（只是被子类实例自身属性遮蔽了）。

### 4. 原型式继承

不走构造函数，直接拿一个已有对象当原型克隆新对象（也就是 `Object.create` 干的事）：

```javascript
const parent = {
  name: 'Parent',
  skills: ['唱', '跳', 'rap', '篮球'],
  getName() {
    return this.name;
  }
};

const child = Object.create(parent);
child.name = 'Junsen';
child.skills.push('写代码');

const anotherChild = Object.create(parent);
console.log(anotherChild.getName()); // Parent
console.log(anotherChild.skills);    // ['唱', '跳', 'rap', '篮球', '写代码']
```

适合简单的对象复用，但和原型链继承一样，引用类型属性在多个子对象之间共享。

### 5. 寄生式继承

在原型式继承外面包一层函数，顺手给新对象挂点增强方法：

```javascript
function Parent(name) {
  this.name = name;
  this.skills = ['唱', '跳', 'rap', '篮球'];
}

Parent.prototype.getName = function () {
  return this.name;
};

function createObj(o) {
  const clone = Object.create(o);
  clone.say = function () {
    console.log('hi');
  };
  return clone;
}

const instance = createObj(new Parent('Junsen'));
console.log(instance.getName()); // Junsen
instance.say();                  // hi
```

每次调用都会重新造一遍 `clone.say`，方法依然没法复用。

### 6. 寄生组合式继承

ES5 里最标准的终极方案——修掉「组合继承调两次父类构造函数」的毛病。既然 `Child.prototype` 只需要链接到 `Parent.prototype`，那就别 `new Parent()` 了，直接用 `Object.create(Parent.prototype)` 造一个干净的原型副本：

```javascript
function Parent(name) {
  this.name = name;
  this.skills = ['唱', '跳', 'rap', '篮球'];
}

Parent.prototype.getName = function () {
  return this.name;
};

function Child(name, age) {
  Parent.call(this, name); // 只在这里调用一次父类构造函数
  this.age = age;
}

Child.prototype = Object.create(Parent.prototype);
Child.prototype.constructor = Child;

Child.prototype.getAge = function () {
  return this.age;
};

const child1 = new Child('Junsen', 23);
console.log(child1.getName()); // Junsen
console.log(child1.getAge());  // 23
console.log(child1.skills);    // ['唱', '跳', 'rap', '篮球']
```

Babel 把 ES6 的 `class Child extends Parent` 转译成 ES5 时，核心做的就是这一套。

## 四、`new` 操作符到底干了什么

`new Foo(...args)` 表面看就一个关键字，内部实际依次执行四步：

1. 创建一个空对象。
2. 把空对象的原型 `[[Prototype]]` 指向 `Foo.prototype`。
3. 以这个空对象为 `this` 执行构造函数 `Foo`。
4. 如果构造函数显式返回了一个引用类型（对象或函数），就返回它；否则返回第 1 步创建的对象。

手写模拟一下：

```javascript
function objectFactory(constructor, ...args) {
  const obj = Object.create(constructor.prototype);
  const result = constructor.apply(obj, args);
  const isObject = result !== null && (typeof result === 'object' || typeof result === 'function');
  return isObject ? result : obj;
}

const obj = objectFactory(Person, 'Junsen', 18);
console.log(obj); // Person { name: 'Junsen', age: 18 }
```

## 五、`this` 指向与手写 `call` / `apply` / `bind`

### `this` 的四条绑定规则

普通函数的 `this` 不是在定义时决定的，而是在**调用时**确定的，按优先级从高到低排：

1. **构造器调用（`new`）**：指向新创建的实例对象。
2. **显式绑定（`call` / `apply` / `bind`）**：指向传入的第一个参数（非严格模式下传 `null`/`undefined` 会退回到全局对象）。
3. **隐式绑定（对象方法调用 `obj.fn()`）**：指向点号前面的调用对象 `obj`。
4. **默认绑定（独立函数调用 `fn()`）**：非严格模式下指向全局对象（浏览器里是 `window`），严格模式下是 `undefined`。

> 箭头函数是个例外：它没有自己的 `this`，直接沿用定义时外层词法作用域里的 `this`，`call`/`apply`/`bind` 也改不动它。

### `call`、`apply`、`bind` 的区别

三者都是用来手动指定函数执行时的 `this`，差异就在**传参形式**和**执行时机**：

- `call(ctx, a, b)`：参数逐个传入，**立即执行**并返回结果。
- `apply(ctx, [a, b])`：参数打包成数组（或类数组）传入，**立即执行**并返回结果。
- `bind(ctx, a)`：参数逐个传入（支持柯里化预置部分参数），**不立即执行**，而是返回一个绑定好 `this` 的新函数，以后随时再调。

### 手写实现

`call` 和 `apply` 的核心思路一样：利用「隐式绑定」规则，把原函数临时挂到目标 `context` 对象的一个唯一 `Symbol` 属性上，用 `context[fn](...)` 调完后再 `delete` 掉，避免污染原对象属性。

```javascript
Function.prototype.myCall = function (context, ...args) {
  if (typeof this !== 'function') {
    throw new TypeError('The object is not callable');
  }

  context = context == null ? globalThis : Object(context);
  const fn = Symbol('fn');
  context[fn] = this;

  const result = context[fn](...args);
  delete context[fn];
  return result;
};

Function.prototype.myApply = function (context, argsArray) {
  if (typeof this !== 'function') {
    throw new TypeError('The object is not callable');
  }

  context = context == null ? globalThis : Object(context);
  const fn = Symbol('fn');
  context[fn] = this;

  const result = argsArray ? context[fn](...argsArray) : context[fn]();
  delete context[fn];
  return result;
};
```

`bind` 的基础版只需要用闭包存住原函数和预置参数，返回一个新函数，调用时拼接剩余参数再 `apply` 即可：

```javascript
Function.prototype.myBind = function (context, ...args) {
  if (typeof this !== 'function') {
    throw new TypeError('The object is not callable');
  }

  const self = this;
  return function (...innerArgs) {
    return self.apply(context, args.concat(innerArgs));
  };
};
```

> 顺带提一嘴：原生 `bind` 返回的函数还可以当构造函数拿去 `new`，真要完全对齐规范，需要在返回函数里判断 `this instanceof boundFn` 并维护原型链；日常面试或理解原理，上面这版已经把 `bind` 的核心逻辑表达清楚了。
