// 只在测试网关内生效；公共目录、遥测和真实上游不参与测试。
const originalFetch = globalThis.fetch;
const preconnect = Reflect.get(originalFetch, 'preconnect');
globalThis.fetch = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== process.env['CHAT_E2E_MODEL_ORIGIN']) {
      return Promise.reject(new Error('Web E2E only permits fetch to the scripted model'));
    }
    return originalFetch(input, { ...init, redirect: 'error' });
  },
  preconnect ? { preconnect } : {},
) as typeof fetch;
