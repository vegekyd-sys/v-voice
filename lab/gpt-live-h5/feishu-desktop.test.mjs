import assert from 'node:assert/strict';
import test from 'node:test';
import {feishuDesktopContainer,feishuWindowLink,feishuWindowPage,microphoneDeniedMessage} from './feishu-desktop.mjs';

// Invented user agents shaped like the clients they stand for.
const mac='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const windows='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

test('desktop Feishu conversation tabs and web windows are told apart by the WebApp token', () => {
  assert.equal(feishuDesktopContainer(`${mac} Lark/8.9.7 LarkLocale/zh_CN Electron/Native`), 'embedded');
  assert.equal(feishuDesktopContainer(`${windows} Feishu/8.1.0 LarkLocale/zh_CN Electron/Native`), 'embedded');
  for (const mode of ['window', 'appCenter', 'window-semi'])
    assert.equal(feishuDesktopContainer(`${mac} Lark/8.9.7 LarkLocale/zh_CN Electron/Native WebApp/${mode} SuperApp`), 'window');
});

test('phones and ordinary browsers are never treated as desktop Feishu', () => {
  assert.equal(feishuDesktopContainer('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Lark/7.30.0 LarkLocale/zh_CN'), null);
  assert.equal(feishuDesktopContainer('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36 Lark/7.30.0'), null);
  assert.equal(feishuDesktopContainer('Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Lark/7.30.0'), null);
  assert.equal(feishuDesktopContainer(mac), null);
  assert.equal(feishuDesktopContainer(`${mac} LarkTools`), null);
  assert.equal(feishuDesktopContainer(undefined), null);
});

test('the window AppLink reopens this conversation phone page and nothing else', () => {
  const page = feishuWindowPage('https://voice.example/voice/', 'feishu_fixture-chat');
  assert.equal(page, 'https://voice.example/voice/feishu?phone=feishu_fixture-chat');
  const link = new URL(feishuWindowLink(page));
  assert.equal(link.origin + link.pathname, 'https://applink.feishu.cn/client/web_url/open');
  assert.equal(link.searchParams.get('mode'), 'window');
  assert.equal(link.searchParams.get('url'), page);
  assert.throws(() => feishuWindowLink('http://voice.example/voice/feishu?phone=x'));
});

test('a refused microphone is explained for the place it was refused in', () => {
  assert.equal(microphoneDeniedMessage(null), '请允许麦克风访问后重试。');
  assert.match(microphoneDeniedMessage('embedded'), /独立窗口/);
  assert.match(microphoneDeniedMessage('window'), /飞书/);
  assert.doesNotMatch(microphoneDeniedMessage('window'), /^请允许麦克风访问/);
});
