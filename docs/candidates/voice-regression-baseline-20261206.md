# 电话回归测试基线（2026-12-06）

这份是之后 SeedRealtime 重构、全双工路径 A/B、讲解方式 A/B 的验收基线。测试是 V 上的合成 App 通话（`scripts/candidate/regression/`，说明见其中 README.md）：App 同一条线（Opus，上行 96 kbps），台词由 macOS 语音合成、内容全部编造，相机画面是灰底色块。合成通话不代表真机：手机回声消除、真人语速、多账号权限仍要真机验收。

## 跑了什么

<!-- RUNS -->

## 结果

<!-- RESULTS -->

## 怎么读

<!-- READING -->

## 复现

```bash
scripts/candidate/regression/run.sh --candidate <候选> --port <端口> --model seedrealtime --set core --echo 0,0.05,0.1
scripts/candidate/regression/run.sh --report <本机 run 目录 A> <本机 run 目录 B>
```

每通之前检查候选上没有真人通话；只拨候选，不拨生产。
