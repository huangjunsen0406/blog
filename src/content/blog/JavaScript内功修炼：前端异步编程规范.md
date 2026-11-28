---
title: 'JavaScript内功修炼：前端异步编程规范'
description: '前端笔记'
pubDate: '2024-04-03 15:54:00'
tags: ["前端", "JavaScript"]
categories: ["前端"]
---

JavaScript 从诞生起就是单线程的——毕竟最初是拿来操作 DOM 的，多线程同时改同一个节点会引出一堆锁和竞态问题。单线程带来的直接后果就是不能阻塞主线程，网络请求、定时器和 I/O 只能走**异步非阻塞 + 事件循环**。

早期全靠回调函数硬写，请求一嵌套就变成「回调地狱」，错误处理也碎得一塌糊涂。`Promise` 的出现把异步抽象成了一个状态可控的对象：支持 `.then` 链式传递、集中 `.catch` 捕获异常，还提供了 `all` / `race` 等并发组合工具；后来的 `async/await` 本质上也是建立在 `Promise` 之上的语法糖。

想把这块基础补扎实的，可以先看这几篇扩展阅读：
- [异步 JavaScript 简介（MDN）](https://developer.mozilla.org/zh-CN/docs/Learn/JavaScript/Asynchronous/Introducing)
- [异步编程那些事](https://yanhaijing.com/javascript/2017/08/02/talk-async/)
- [深入理解 JavaScript 异步编程（一）：异步](https://www.jeremyjone.com/766/)

这篇笔记不背概念，直接从原生 `Promise` 的行为拆起，一步步手写一个符合 Promise/A+ 核心规范的 `MyPromise`。

## 一、先看 `resolve` 和 `reject` 的行为

先跑三段最简单的原生代码观察状态变化：

```javascript
let p1 = new Promise((resolve, reject) => {
  resolve('success');
  reject('fail');
});
console.log('p1', p1);

let p2 = new Promise((resolve, reject) => {
  reject('success');
  resolve('fail');
});
console.log('p2', p2);

let p3 = new Promise((resolve, reject) => {
  throw 'error';
});
console.log('p3', p3);
```

![image-20240403155828077](./images/js-async-programming/prv98a-2.png)

规律很明确：
1. 初始状态是 `pending`，调用 `resolve` 变为 `fulfilled`，调用 `reject` 变为 `rejected`。
2. **状态一旦落定就不可逆**，后面再调 `resolve` 或 `reject` 统统无效。
3. 执行器 `executor` 里同步 `throw` 异常，等价于调用 `reject(error)`。

### 第一版：实现状态机

把状态流转和异常捕获先搭起来。注意把 `#resolve` / `#reject` 传给外部 `executor` 时要 `.bind(this)`，否则外部直接裸调时 `this` 会丢失。

```javascript
const PENDING = 'pending';
const FULFILLED = 'fulfilled';
const REJECTED = 'rejected';

class MyPromise {
  PromiseState;
  PromiseResult;

  constructor(executor) {
    this.initValue();
    try {
      executor(this.#resolve.bind(this), this.#reject.bind(this));
    } catch (error) {
      this.#reject(error);
    }
  }

  initValue() {
    this.PromiseState = PENDING;
    this.PromiseResult = undefined;
  }

  #changeStatus(state, value) {
    if (this.PromiseState !== PENDING) return;
    this.PromiseState = state;
    this.PromiseResult = value;
  }

  #resolve(value) {
    this.#changeStatus(FULFILLED, value);
  }

  #reject(reason) {
    this.#changeStatus(REJECTED, reason);
  }
}
```

测一下三种情况：

```javascript
// 状态变更
const test1 = new MyPromise((resolve) => resolve('success'));
const test2 = new MyPromise((_, reject) => reject('fail'));
console.log(test1, test2);
```

![image-20240403162104687](./images/js-async-programming/prxbiq-2.png)

```javascript
// 状态不可逆
const test3 = new MyPromise((resolve, reject) => {
  resolve('success');
  reject('fail');
});
console.log(test3); // fulfilled: 'success'
```

![image-20240403162330753](./images/js-async-programming/pry3jx-2.png)

```javascript
// 捕获同步异常
const test4 = new MyPromise(() => {
  throw 'fail';
});
console.log(test4); // rejected: 'fail'
```

![image-20240403162451594](./images/js-async-programming/ps84tj-2.png)

## 二、拆解并实现 `then`

继续看原生 `then` 的几种典型用法：

```javascript
// 1. 同步 resolve：马上输出 success
new Promise((resolve) => {
  resolve('success');
}).then(
  (res) => console.log(res),
  (err) => console.log(err)
);

// 2. 异步 reject：1 秒后输出 fail
new Promise((_, reject) => {
  setTimeout(() => reject('fail'), 1000);
}).then(
  (res) => console.log(res),
  (err) => console.log(err)
);

// 3. 链式调用：输出 200
new Promise((resolve) => {
  resolve(100);
})
  .then((res) => 2 * res, (err) => console.log(err))
  .then((res) => console.log(res), (err) => console.log(err));
```

![image-20240403162635677](./images/js-async-programming/hfmiq6-2.png)

拆下来，`then` 要搞定四件事：
1. **回调透传**：如果没传 `onFulfilled` 或 `onRejected`（或者传的不是函数），要把值和错误原样往后透传。
2. **异步挂起**：调 `then` 时如果当前还是 `pending`（比如 `resolve` 写在 `setTimeout` 里），得先把回调存进队列（`onFulfilledCallbacks` / `onRejectedCallbacks`），等 `#changeStatus` 真正改变状态时再依次清空执行。
3. **微任务调度**：规范要求 `then` 的回调必须是异步执行的微任务，这里用原生 `queueMicrotask` 包一层，顺便也解决了在 `new MyPromise` 内部引用 `thenPromise` 时的作用域问题。
4. **链式返回值解析**：每次 `then` 都要返回一个新的 `MyPromise`。
   - 如果回调返回了 `thenPromise` 自己，属于循环引用，直接 `reject(TypeError)`。
   - 如果返回了另一个 Promise / thenable，就等那个 Promise 落定后再决定 `thenPromise` 的状态。
   - 普通值直接 `resolve(result)`；抛异常直接 `reject(error)`。

### 第二版：加上 `then` 与链式调用

```javascript
const PENDING = 'pending';
const FULFILLED = 'fulfilled';
const REJECTED = 'rejected';

class MyPromise {
  PromiseState;
  PromiseResult;
  onFulfilledCallbacks = [];
  onRejectedCallbacks = [];

  constructor(executor) {
    this.initValue();
    try {
      executor(this.#resolve.bind(this), this.#reject.bind(this));
    } catch (error) {
      this.#reject(error);
    }
  }

  initValue() {
    this.PromiseState = PENDING;
    this.PromiseResult = undefined;
  }

  #changeStatus(state, value) {
    if (this.PromiseState !== PENDING) return;
    this.PromiseState = state;
    this.PromiseResult = value;
    this.#executeCallbacks();
  }

  #resolve(value) {
    this.#changeStatus(FULFILLED, value);
  }

  #reject(reason) {
    this.#changeStatus(REJECTED, reason);
  }

  #executeCallbacks() {
    const queue =
      this.PromiseState === FULFILLED
        ? this.onFulfilledCallbacks
        : this.onRejectedCallbacks;

    while (queue.length) {
      queue.shift()();
    }
  }

  then(onFulfilled, onRejected) {
    onFulfilled = typeof onFulfilled === 'function' ? onFulfilled : (value) => value;
    onRejected =
      typeof onRejected === 'function'
        ? onRejected
        : (reason) => {
            throw reason;
          };

    const thenPromise = new MyPromise((resolve, reject) => {
      const resolvePromise = (callback) => {
        queueMicrotask(() => {
          try {
            const result = callback(this.PromiseResult);
            if (result === thenPromise) {
              throw new TypeError('Chaining cycle detected for promise');
            }
            if (result instanceof MyPromise) {
              result.then(resolve, reject);
            } else {
              resolve(result);
            }
          } catch (error) {
            reject(error);
          }
        });
      };

      if (this.PromiseState === FULFILLED) {
        resolvePromise(onFulfilled);
      } else if (this.PromiseState === REJECTED) {
        resolvePromise(onRejected);
      } else {
        this.onFulfilledCallbacks.push(() => resolvePromise(onFulfilled));
        this.onRejectedCallbacks.push(() => resolvePromise(onRejected));
      }
    });

    return thenPromise;
  }
}
```

跑一下同步链式、异步嵌套和异常捕获三个用例：

```javascript
// 1. 同步链式调用
new MyPromise((resolve) => resolve(1))
  .then((value) => {
    console.log(value); // 1
    return value + 1;
  })
  .then((value) => {
    console.log(value); // 2
  });

// 2. 异步嵌套 MyPromise
new MyPromise((resolve) => {
  setTimeout(() => resolve(2), 1000);
})
  .then((value) => {
    console.log(value); // 1 秒后打印 2
    return new MyPromise((resolve) => {
      setTimeout(() => resolve(value + 2), 1000);
    });
  })
  .then((value) => {
    console.log(value); // 2 秒后打印 4
  });

// 3. 异常捕获
new MyPromise(() => {
  throw new Error('Test Error');
}).then(
  (value) => console.log(value),
  (error) => console.error(error.message) // Test Error
);
```

## 三、顺便聊聊 `queueMicrotask`

上面直接用了内置的 `queueMicrotask`（详细文档可参考 [MDN 微任务指南](https://developer.mozilla.org/zh-CN/docs/Web/API/HTML_DOM_API/Microtask_guide)）。它做的事很简单：把回调塞进当前宏任务末尾的微任务队列，在下一个宏任务开始前执行。

```javascript
console.log('Script start');

setTimeout(() => {
  console.log('setTimeout'); // 宏任务
}, 0);

queueMicrotask(() => {
  console.log('queueMicrotask'); // 微任务
});

Promise.resolve().then(() => {
  console.log('Promise.then'); // 微任务
});

console.log('Script end');
// 输出顺序：Script start -> Script end -> queueMicrotask -> Promise.then -> setTimeout
```

如果要兼容没有原生 `queueMicrotask` 的老环境，可以按环境降级手写一个（参考渡一袁老师的写法）：Node 里用 `process.nextTick`，浏览器里借用 `MutationObserver` 监听文本节点变动触发微任务，实在不支持再兜底 `setTimeout`：

```javascript
function runMicroTask(fn) {
  if (typeof process === 'object' && typeof process.nextTick === 'function') {
    process.nextTick(fn);
  } else if (typeof MutationObserver === 'function') {
    let counter = 1;
    const observer = new MutationObserver(() => {
      fn();
      observer.disconnect();
    });
    const textNode = document.createTextNode(String(counter));
    observer.observe(textNode, { characterData: true });
    counter = (counter + 1) % 2;
    textNode.data = String(counter);
  } else {
    setTimeout(fn, 0);
  }
}
```

## 四、补全 Promise/A+ 常用方法

前面第二版用 `result instanceof MyPromise` 判断 Promise 有个局限：没法兼容原生 `Promise` 或者其他第三方符合规范的 `thenable` 对象。按 Promise/A+ 规范，只要是非空对象或函数、且拥有函数类型的 `then` 属性，都应该按 Promise 处理：

```javascript
function isPromiseLike(obj) {
  return !!(obj && (typeof obj === 'object' || typeof obj === 'function') && typeof obj.then === 'function');
}
```

把 `isPromiseLike` 替换进去，再补齐平时常用的实例方法（`catch`、`finally`）和静态方法（`resolve`、`reject`、`all`、`race`、`allSettled`、`any`），就是一版完整的 `MyPromise`：

```javascript
const PENDING = 'pending';
const FULFILLED = 'fulfilled';
const REJECTED = 'rejected';

function isPromiseLike(obj) {
  return !!(
    obj &&
    (typeof obj === 'object' || typeof obj === 'function') &&
    typeof obj.then === 'function'
  );
}

class MyPromise {
  PromiseState;
  PromiseResult;
  onFulfilledCallbacks = [];
  onRejectedCallbacks = [];

  constructor(executor) {
    this.initValue();
    try {
      executor(this.#resolve.bind(this), this.#reject.bind(this));
    } catch (error) {
      this.#reject(error);
    }
  }

  initValue() {
    this.PromiseState = PENDING;
    this.PromiseResult = undefined;
  }

  #changeStatus(state, value) {
    if (this.PromiseState !== PENDING) return;
    this.PromiseState = state;
    this.PromiseResult = value;
    this.#executeCallbacks();
  }

  #resolve(value) {
    this.#changeStatus(FULFILLED, value);
  }

  #reject(reason) {
    this.#changeStatus(REJECTED, reason);
  }

  #executeCallbacks() {
    const queue =
      this.PromiseState === FULFILLED
        ? this.onFulfilledCallbacks
        : this.onRejectedCallbacks;

    while (queue.length) {
      queue.shift()();
    }
  }

  then(onFulfilled, onRejected) {
    onFulfilled = typeof onFulfilled === 'function' ? onFulfilled : (value) => value;
    onRejected =
      typeof onRejected === 'function'
        ? onRejected
        : (reason) => {
            throw reason;
          };

    const thenPromise = new MyPromise((resolve, reject) => {
      const resolvePromise = (callback) => {
        queueMicrotask(() => {
          try {
            const result = callback(this.PromiseResult);
            if (result === thenPromise) {
              throw new TypeError('Chaining cycle detected for promise');
            }
            if (isPromiseLike(result)) {
              result.then(resolve, reject);
            } else {
              resolve(result);
            }
          } catch (error) {
            reject(error);
          }
        });
      };

      if (this.PromiseState === FULFILLED) {
        resolvePromise(onFulfilled);
      } else if (this.PromiseState === REJECTED) {
        resolvePromise(onRejected);
      } else {
        this.onFulfilledCallbacks.push(() => resolvePromise(onFulfilled));
        this.onRejectedCallbacks.push(() => resolvePromise(onRejected));
      }
    });

    return thenPromise;
  }

  catch(onRejected) {
    return this.then(null, onRejected);
  }

  finally(onSettled) {
    return this.then(
      (data) => {
        onSettled();
        return data;
      },
      (reason) => {
        onSettled();
        throw reason;
      }
    );
  }

  static resolve(data) {
    if (data instanceof MyPromise) return data;
    return new MyPromise((resolve, reject) => {
      if (isPromiseLike(data)) {
        data.then(resolve, reject);
      } else {
        resolve(data);
      }
    });
  }

  static reject(reason) {
    return new MyPromise((_, reject) => {
      reject(reason);
    });
  }

  static all(promises) {
    return new MyPromise((resolve, reject) => {
      const list = Array.from(promises);
      if (list.length === 0) return resolve([]);

      const result = new Array(list.length);
      let count = 0;

      list.forEach((item, index) => {
        MyPromise.resolve(item).then((res) => {
          result[index] = res;
          count++;
          if (count === list.length) {
            resolve(result);
          }
        }, reject);
      });
    });
  }

  static race(promises) {
    return new MyPromise((resolve, reject) => {
      for (const item of promises) {
        MyPromise.resolve(item).then(resolve, reject);
      }
    });
  }

  static allSettled(promises) {
    return new MyPromise((resolve) => {
      const list = Array.from(promises);
      if (list.length === 0) return resolve([]);

      const result = new Array(list.length);
      let count = 0;

      const settle = (entry, index) => {
        result[index] = entry;
        count++;
        if (count === list.length) {
          resolve(result);
        }
      };

      list.forEach((item, index) => {
        MyPromise.resolve(item).then(
          (value) => settle({ status: 'fulfilled', value }, index),
          (reason) => settle({ status: 'rejected', reason }, index)
        );
      });
    });
  }

  static any(promises) {
    return new MyPromise((resolve, reject) => {
      const list = Array.from(promises);
      if (list.length === 0) {
        return reject(new AggregateError([], 'All promises were rejected'));
      }

      const errors = new Array(list.length);
      let count = 0;

      list.forEach((item, index) => {
        MyPromise.resolve(item).then(resolve, (err) => {
          errors[index] = err;
          count++;
          if (count === list.length) {
            reject(new AggregateError(errors, 'All promises were rejected'));
          }
        });
      });
    });
  }
}
```

## 五、自测验证

写完以后把链式调用、嵌套 Promise、错误冒泡和四个静态并发方法都跑一遍：

```javascript
const delay = (val, ms, shouldReject = false) =>
  new MyPromise((resolve, reject) => {
    setTimeout(() => (shouldReject ? reject(val) : resolve(val)), ms);
  });

// 1. 链式传值与嵌套 Promise
delay('First', 300)
  .then((res) => {
    console.log(res); // First
    return delay(`${res} -> Nested`, 300);
  })
  .then((res) => console.log(res)); // First -> Nested

// 2. 错误捕获（同步 throw 与嵌套 reject）
delay('Start', 200)
  .then(() => {
    throw new Error('Custom error');
  })
  .catch((err) => console.error(err.message)); // Custom error

delay('Outer', 200)
  .then(() => delay('Nested rejected', 200, true))
  .catch((err) => console.error(err)); // Nested rejected

// 3. all / race / any / allSettled
MyPromise.all([delay('p1', 100), delay('p2', 200), delay('p3', 300)])
  .then((values) => console.log('all:', values)); // ['p1', 'p2', 'p3']

MyPromise.race([delay('fast', 100), delay('slow', 300)])
  .then((val) => console.log('race:', val)); // fast

MyPromise.any([delay('err1', 100, true), delay('ok2', 200), delay('ok3', 300)])
  .then((val) => console.log('any:', val)); // ok2

MyPromise.allSettled([delay('ok1', 100), delay('err2', 200, true), delay('ok3', 300)])
  .then((results) => console.log('allSettled:', results));
```

自己从头手写一遍 `MyPromise`，平时用 `async/await` 时对微任务顺序、`catch` 之后还能不能继续 `then`、以及 `all` 和 `allSettled` 的边界差异就再也不会迷糊了。
