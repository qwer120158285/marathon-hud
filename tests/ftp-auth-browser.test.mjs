/**
 * FTP 认证开关（#62）的浏览器冒烟：复用 editor-page 接缝。
 *
 * 只验证面板上可见的行为：默认匿名、关闭后显示用户名与密码框且密码不回显、
 * 两种状态分别把正确的认证字段带进 HTTP 请求、远程目录选择与密码都不写入
 * 浏览器存储。不测内部私有状态，真实网络连的是本地假 FTP 服务。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluate, chrome, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { startFakeFtp } from './helpers/fake-ftp.mjs';

const SECRET = 'browser-secret-never-persist';

/** 浏览器存储里不允许出现任何 FTP 凭据或远程目录偏好（按键名与值双重检查）。 */
function assertNoFtpPersistence(tuples) {
  const leaking = tuples.filter(([key, value]) => (
    /ftp|transfer|remote|cred|pass/i.test(key)
    || String(value).includes(SECRET)
    || String(value).includes('/uploads')
  ));
  assert.deepEqual(leaking, [], 'FTP 凭据与远程目录选择不得写入浏览器存储');
}

const STORAGE_DUMP = `(() => {
  const dump = (store) => Array.from({ length: store.length }, (_, i) => {
    const key = store.key(i);
    return [key, store.getItem(key)];
  });
  return dump(localStorage).concat(dump(sessionStorage));
})()`;

test(
  'FTP 面板匿名开关默认开启，关闭后显示用户名密码框且只在该状态发送凭据',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 120000 },
  async (t) => {
    const authFtp = await startFakeFtp(t, {
      dirs: ['uploads'], auth: { user: 'tester', password: SECRET },
    });
    const anonFtp = await startFakeFtp(t, { dirs: ['uploads'] });

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      const initial = await evaluate(cdp, sessionId, `(() => ({
        anonymous: document.getElementById('ftp-anonymous')?.checked,
        credentialsHidden: document.getElementById('ftp-credentials')?.hidden,
        credentialsDisplay: getComputedStyle(document.getElementById('ftp-credentials')).display,
        user: !!document.getElementById('ftp-user'),
        passwordType: document.getElementById('ftp-password')?.type,
        passwordValue: document.getElementById('ftp-password')?.value,
      }))()`);
      assert.deepEqual(initial, {
        anonymous: true,
        credentialsHidden: true,
        credentialsDisplay: 'none',
        user: true,
        passwordType: 'password',
        passwordValue: '',
      });

      await evaluate(cdp, sessionId, `(() => {
        window.__ftpBodies = [];
        const original = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const url = String(input);
          if (url.includes('/api/transfer') && init?.body) {
            window.__ftpBodies.push({ url, body: JSON.parse(init.body) });
          }
          return original(input, init);
        };
        const toggle = document.getElementById('ftp-anonymous');
        toggle.checked = false;
        toggle.dispatchEvent(new Event('change', { bubbles: true }));
        document.getElementById('ftp-toggle').click();
        document.getElementById('ftp-host').value = ${JSON.stringify(authFtp.host)};
        document.getElementById('ftp-port').value = ${JSON.stringify(String(authFtp.port))};
        document.getElementById('ftp-user').value = 'tester';
        document.getElementById('ftp-password').value = ${JSON.stringify(SECRET)};
        document.getElementById('ftp-browse').click();
        return true;
      })()`);

      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("ftp-dir-status").textContent',
        (value) => typeof value === 'string' && value.includes('uploads'),
        '带用户名密码浏览远程目录',
      );
      const authState = await evaluate(cdp, sessionId, `(() => ({
        credentialsHidden: document.getElementById('ftp-credentials').hidden,
        credentialsDisplay: getComputedStyle(document.getElementById('ftp-credentials')).display,
        bodies: window.__ftpBodies,
        bodyText: document.body.innerText,
        storage: ${STORAGE_DUMP},
      }))()`);
      assert.equal(authState.credentialsHidden, false);
      assert.notEqual(authState.credentialsDisplay, 'none', '关闭开关后凭据框必须可见');
      assert.equal(authState.bodyText.includes(SECRET), false, '密码不得回显到页面文本');
      assertNoFtpPersistence(authState.storage);
      const authBody = authState.bodies.find(({ url }) => url.includes('/api/transfer/browse'));
      assert.equal(authBody?.body.user, 'tester');
      assert.equal(authBody?.body.password, SECRET);
      assert.deepEqual(authFtp.logins, [{ user: 'tester', password: SECRET }]);

      // 选中远程目录只用于本次发送，不写浏览器存储。
      await evaluate(cdp, sessionId, `(() => {
        const button = [...document.querySelectorAll('[data-ftp-dir]')]
          .find((item) => item.dataset.ftpDir === 'uploads');
        button.click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'window.__ftpBodies.length',
        (count) => count >= 2,
        '选中目录后再次浏览',
      );
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("ftp-browse").disabled',
        (disabled) => disabled === false,
        '目录浏览按钮恢复可用',
      );

      await evaluate(cdp, sessionId, `(() => {
        const toggle = document.getElementById('ftp-anonymous');
        toggle.checked = true;
        toggle.dispatchEvent(new Event('change', { bubbles: true }));
        document.getElementById('ftp-host').value = ${JSON.stringify(anonFtp.host)};
        document.getElementById('ftp-port').value = ${JSON.stringify(String(anonFtp.port))};
        document.getElementById('ftp-browse').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'window.__ftpBodies.length',
        (count) => count >= 3,
        '匿名状态再次浏览',
      );
      const anonState = await evaluate(cdp, sessionId, `(() => ({
        credentialsHidden: document.getElementById('ftp-credentials').hidden,
        credentialsDisplay: getComputedStyle(document.getElementById('ftp-credentials')).display,
        userValue: document.getElementById('ftp-user').value,
        passwordValue: document.getElementById('ftp-password').value,
        bodies: window.__ftpBodies,
        consoleErrors: document.body.dataset.consoleErrors,
        storage: ${STORAGE_DUMP},
      }))()`);
      assert.equal(anonState.credentialsHidden, true);
      assert.equal(anonState.credentialsDisplay, 'none', '匿名登录时凭据框必须真正不可见');
      assert.equal(anonState.userValue, '');
      assert.equal(anonState.passwordValue, '');
      assert.equal(anonState.consoleErrors, '0');
      assertNoFtpPersistence(anonState.storage);
      for (const { body } of anonState.bodies.slice(2)) {
        assert.equal(Object.hasOwn(body, 'user'), false, '匿名请求不得带 user');
        assert.equal(Object.hasOwn(body, 'password'), false, '匿名请求不得带 password');
      }
      assert.ok(anonFtp.commands.some((command) => /^USER anonymous$/i.test(command)));
    });
  },
);
