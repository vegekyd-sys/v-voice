# V Voice 个人 iPhone 单应用候选

本目录用于个人开发验证。普通 `ios/project.yml` 不依赖这个目录或 Poki。只有独立生成的工程启用 `PRIVATE_PHONE`。在「设置 → 控制这台 iPhone」管理设备，通话继续走原 H5、CallCoordinator、WebRTC 154、操作按钮和 VVoiceActivity。普通安装和候选使用同一应用标识，禁止拿测试包随意覆盖正式手机。

## 实现边界

- V Voice 主进程加载 Swift 5 静态库 PhoneEngine。它编译自 `versions.json` 指定的公开 Poki 源码，包含 AppModel、LiveCore、PokiCore、AskPoki、ChatModel、RustLauncher 和 PKInProcess。PokiApp、第二套语音快捷指令、独立 Runner、Poki 小组件和本地 MCP 监听入口不启用。无需安装、打开或保活 Poki。原生工具、MLX 和模型配置依赖仍较重。
- 语音、飞书、后台 V 继续由 Gateway 检查身份，通过原 v-iphone 队列互斥访问同一绑定。网页没有新增发起手机动作或授予权限的接口。手机面板不根据当前会话决定权限。不得把接通 Public 当作个人授权。
- 未配置的测试包把 `PersonalRelayHost` 和 `PokiPersonalVKey` 留空，不能接生产任务。本人使用的包只固定中继主机名和验签公钥。手机任务所用的 ChatGPT 订阅在 V Voice 内单独登录，账号凭据保存在本应用的钥匙串里。原 V Voice 的绑定、通话模型和历史沿用原存储路径。Poki 的凭据和历史留在其原容器中。
- 用户明确选择「仅本次允许」或「允许并保持连接」之后才启动，设备身份必须唯一。整项委派验证会话、时间、一次性请求标识、完整任务和 Ed25519 签名。look、do 等底层工具仍由原受信中继和服务端策略授权。审批保持最高询问级别。停用会取消委派、拒绝待确认步骤并断开。
- 个人开发版 71 提供保持连接。只有本机明确选择后，正常打开 V Voice 即可恢复连接，无需进入设置。只保存包含中继地址、验签公钥、手机身份和唯一连接凭据摘要的指纹，不保存屏幕、密码或私钥。不会用旧的 wantsOn 或上次一次性允许推断持续授权。停止并断开、忘记全部绑定或移除任务登录凭据会停止接单。原公钥或设备绑定变化需要重新允许。
- 在 iOS 27 上，同一次开机的系统许可可能跨进程保留。每次普通启动仍要在可见时完成一次本进程的自动化准备，确认上游已成功打开会话。空闲关闭会话后沿用本次进程的成功记录。许可缺失、过期或拒绝时不自动触发新的系统请求，需在前台由本人确认。
- 持续授权期间由 V Voice 管理上游 KeepAlive 播放，等待任务时只用混音静音输出，不录音、不启动通话、不启用 Poki 的后台定位和屏幕历史。可能增加耗电。Voice 通话或试听优先，结束后有持续授权才恢复。没有待命音频时，才为已验签任务单独申请临时后台时间，过期时停止任务和待确认步骤。断线会重做签名握手，不重发任务。
- 保持连接会先在前台准备自动化。中继握手与首次自动化是两步，只有 iOS 确认后才显示可在后台操作。正常打开时若重启后还需要系统确认，首页显示入口，通话时不打断。沿用 Poki 的系统授权检查和空闲休眠策略。取消或错过系统确认会撤销自动连接，绝不尝试输入密码。
- 有传输截止时间的长任务每次最多等 20 秒就返回已有的工作中状态，给后台调度和网络传输留余量。V 通过原有的 check 查询同一项任务，客户端不再发起第二份操作。
- 仅本次允许不播放待命音频，切走后系统可能暂停。持续接单也不保证永久在线。锁屏不会自动解锁，iOS 挂起或结束进程后可能需要重新打开 V Voice。需要本人确认时仍回到本页。此机制限定个人开发安装，[iOS 后台限制](https://developer.apple.com/forums/thread/685525)和 [App Review Guidelines 2.5.4](https://developer.apple.com/app-store/review/guidelines/#software-requirements)限制后台模式用途，不作为商店分发方案。
- 当前预览版使用 `external` 开发签名，直接用本机进程的 XCTest 执行。需要开发者模式、Mac 准备的开发者磁盘映像及首次本人确认，手机重启后可能需重新连接 Mac 准备服务。执行任务无需另开 Poki 或让 Mac 代点。稳定版沿用原本机回环设置。`tunnel` 是另一个未签名验证选项，需要 Network Extension 授权，不能抢占已有 VPN。此次个人安装没有嵌入该扩展。

## 个人安装和候选版本

- 提交 `145ce42d` 对应本人使用的 1.0.0 (65)，内置 `app-0.5.7-prealpha.3210`。本机的 Calculator 对照包为 64。后续开发使用 67 和 66。69 在 iOS 27 模拟器重新打开后可能无法读取前台应用，已撤出真机候选。71 已在实体手机发现休眠后唤醒失败，已由 72 替代。72 直接覆盖 71。独立本地硬件对照预留 70。原始 Voice 工程的版本设置保持不变。
- 只给已验证的本人委派启用优化。单应用任务可以直接行动，已经观察到手机画面、没有待确认步骤且成功提交独立 `finish_task` 时可复用结果，减少一次模型往返。取消、失败和无画面证据不会作为成功。
- 系统计算器竖屏、直接执行、稳定的数字和运算键、无弹窗或待批项时，连续 2 至 24 个可访问性引用按每组最多 4 个发送。每组预先复查两次控件树、画面稳定和每个目标的原审批规则。组内触点按 100 毫秒间隔按下，45 毫秒抬起。已发送的组不能中途撤回。前台或布局变化、超时及丢失回执会中止后续组，不自动重发。最终结果仍需重新读屏。其他应用继续使用上游逐步检查。
- 67 在回到前台且本次授权仍有效时缩短已在等待中的重连，不中断健康连接，不重启已停止的会话。短时读屏为控件树预留时间，缩短可选的快照设置请求，保留输入和审批时限。

## 跟进上游

- 默认 `stable` 固定在 `app-0.5.5`。用 `PHONE_ENGINE_CHANNEL=preview` 单独构建 `app-0.5.7-prealpha.3210`。两者对应完整提交，打包后写入 `PersonalPhoneRevision`。每个包只含一个版本。预览版不会推送给已安装的用户，也不改变默认版本。
- 按生成工程的实际源码目录递归检查差异，覆盖 Voice 和新增目录。在独立的上游镜像执行 `python3 ios/PersonalPhone/check-upstream.py --fetch --json --require-current "$repo"`。不带 `--fetch` 时只查本地。检查器比较版本号标签，忽略 latest 别名，拒绝标签被覆盖、固定版本消失或回退，不改工作树和固定提交。使用 `--require-current` 时有新提交返回 3，先看差异再决定是否更新。没有开启自动安装或定时任务。
- 先对照上游改动检查引擎、模型、授权、数据格式、许可证和回退兼容性。先更新预览版的标签和提交，按对应源码重建 Rust，单独处理依赖锁定文件。脚本在临时副本上应用适配。生产所用的 V 验签格式和测试源自个人分支 72a89b49，保留任务签名和防重放，去掉开锁授权。关键适配位置或依赖与权限清单发生变化时会中止生成，需逐项审查之后才能更改校验条件。
- 普通语音和网页功能继续独立迭代。Poki 的原生代码须重编、重签和更新 V Voice。用下面的模拟器测试覆盖安装稳定版 → 预览版 → 稳定版。通过后再评估真机、合入和发布。正式使用的版本由明确的提交更新决定。保留旧包和备份，若上游引入不可逆的数据迁移，先验证备份恢复再考虑升级。

## 包的隔离

本人签名包沿用 Voice 发布检查。若网页样式或更新记录变了，先在 Voice 工作树运行 `node ios/scripts/sync-h5-design.mjs` 和 `npm run build:ios-shell`，核对变更后再构建。签名前两套资源都要与网页源文件一致，签名后分别运行标准 Voice 和个人手机的验包脚本。

- 缺省为未配置的测试包。独立本地计算器对照包使用 `PHONE_ENGINE_CHANNEL=preview PHONE_HARDWARE_REVIEW=1` 配合 `external`，验包额外传 `--hardware-review`。这个包只用于经批准的设备窗口。环境开关只接受固定对照模式，不接受外部任务、文本或坐标。
- 本人安装时才给 `external` 指定 `PHONE_OWNER_PROFILE`。它指向仓库外权限 0600 的 JSON，仅含公开字段 `host` 和 `verification`。使用同一文件给 `verify.py` 传 `--owner-profile`，并用 `--build` 核验构建号。不要把配置、设备身份或屏幕放入仓库。不能在一个包里同时启用测试入口和本人中继。
- 仅首次受控交接时用 `--voice-phone-setup` 展开面板。本人登录并允许之后才写临时登记回执，含身份标签与连接凭据的摘要。回执使用完整文件保护，在停止、超时或下次初始化时清理。只有用户明确授权迁移、旧端无任务、留有回退材料时才可更换唯一绑定。普通打开和升级无需重新注册。

## 本机构建

依赖 Xcode 27.3、XcodeGen、Ruby、Python 3、Rust 和包含两个版本标签的公开 Git 仓库。准备对应的源代码和库可用下列命令，已存在的同源构建可直接复用。使用独立目录，不改正在用的工作树。

```sh
tmp=$(mktemp -d)
repo="$tmp/upstream"
git clone --no-checkout https://github.com/JosssphZhou/poki.git "$repo"
python3 ios/PersonalPhone/check-upstream.py "$repo"
export PHONE_ENGINE_CHANNEL=stable
pin=$(python3 -c 'import json,os;print(json.load(open("ios/PersonalPhone/versions.json"))[os.environ["PHONE_ENGINE_CHANNEL"]]["commit"])')
git -C "$repo" worktree add --detach "$tmp/personal" "$pin"
(
  cd "$tmp/personal" || exit 1
  native/launcher/fetch-idevice.sh
  rustup target add aarch64-apple-ios aarch64-apple-ios-sim
  export IPHONEOS_DEPLOYMENT_TARGET=26.0
  for platform in aarch64-apple-ios aarch64-apple-ios-sim; do
    cargo build --locked --release --target "$platform" --manifest-path native/launcher/Cargo.toml
  done
  native/codex-voice/build.sh build aarch64-apple-ios
)
for mode in external tunnel simulator; do
  ios/PersonalPhone/build.sh "$tmp/personal" "$mode" "$tmp/$mode"
done
```

模拟器单测可以仅编译 aarch64-apple-ios-sim 的启动器并仅生成 simulator，跳过 Codex 真机库。每个目录生成 VVoice.xcodeproj。库链接只用于构建，SwiftPM 按本目录 Package.resolved 锁定，沿用 Xcode 默认的 DerivedData/SourcePackages 布局。不要覆盖其他项目的包缓存或自动更新签名。脚本使用 Release 配置、Swift -Onone 便于检查，并不产生分发归档。模拟器不支持订阅登录，相关 C 入口固定返回失败。真机链接完整的 Codex Rust 库。

```sh
for mode in external tunnel simulator; do
  sdk=iphoneos
  if [ "$mode" = simulator ]; then sdk=iphonesimulator; fi
  python3 ios/PersonalPhone/verify.py "$tmp/$mode/DD/Build/Products/Release-$sdk/VVoice.app" "$mode" --channel "$PHONE_ENGINE_CHANNEL"
done
ios/PersonalPhone/test-auth.sh "$tmp/external"
sim=$(xcrun simctl create VoiceOne-Local com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro com.apple.CoreSimulator.SimRuntime.iOS-26-5)
xcrun simctl bootstatus "$sim" -b
xcrun simctl install "$sim" "$tmp/simulator/DD/Build/Products/Release-iphonesimulator/VVoice.app"
node ios/PersonalPhone/probe.mjs "$sim" "$HOME/vlab-dev/apps/v-iphone/service"
```

另用独立路径构建 preview。两个已验包的模拟器产物可直接运行以下跨版本测试。脚本只接受已启动的 VoiceOne 专用模拟器和未配置中继及公钥的模拟器包。

```sh
ios/PersonalPhone/test-upgrade.sh "$sim" "$HOME/vlab-dev/apps/v-iphone/service" "$stable_app" "$preview_app"
```

已有两个固定提交的启动器时，可直接跑一遍构建、验包、按键与授权单测、断线重连、升级及回退。只需一次创建专用模拟器，不使用手机。再对预览版执行 Voice 本地回归。下列例子使用默认缓存目录。

```sh
ios/PersonalPhone/test-engines.sh "$sim" "$service" "$stable_checkout" "$preview_checkout" "$tmp/dual"
npm ci
ios/PersonalPhone/test-host.sh "$sim" "$tmp/dual/preview" "$tmp/dual/preview/DD"
swift test --package-path "$tmp/dual/preview/native/ios/PokiCore"
```

要求本地 v-iphone 目录同时具备 `mcp`、`core` 和 `service`，且后者已安装 ws。测试通过环回地址和临时密钥完成签名握手、初始化、状态、签名的算式任务、模拟断线后的重新验签和撤销。用同一台模拟器依次验证语音工具取得任务编号并轮询、语音占用期间拒绝文字任务、释放后的文字委派与后台 V 直接委派。每个任务只签发一次。只把临时公钥传进模拟器，NoDevice 拒绝真实设备传输。检查重放、篡改、自带授权及撤销后的请求被拒绝，跨版本保留钥匙串身份、连接凭据和应用容器标记。固定算式代替模型。该测试从本机的 MCP 入口开始，不能证明实际飞书群、通话权限、正式账号或真实历史已迁移。语音测试使用专用模拟器内的麦克风授权和三个本地测试服务，不能证明真实通话效果。

## 后台启动器的回归检查

应用在真机上会用到 Rust 启动器。它在切换实例时既可能同步发送一次旧的 idle，也可能在旧线程结束时晚发一次。72 为每次启动分配独立标识，回调回到主线程后核对标识，显式停止或启动失败时立即作废。当前实例的失败与停止仍照常生效。上游如果改动启动和停止入口，需要复核适配再更新。

两版引擎的联合测试 `test-engines.sh` 会对稳定版和预发布版分别执行此检查。也可以在已生成的工程上运行以下测试。它从生成的 AppModel 提取本次构建实际使用的 Swift 回调代码，注入固定的事件顺序。只需要本机 Swift。可用旧的 71 工程传入另一个路径并加 `--before-fix` 对照故障。

```sh
python3 ios/PersonalPhone/Tests/test-launcher-events.py "$tmp/external"
```

## 隔离模拟器后台接单

使用未配置中继的工程、没有 Poki 和个人账号的 VoiceOne-Background-* 模拟器。选用 26.5 或已安装的兼容运行时。测试目标固定从本机地址进入，不能使用有正式身份的包。基础模式下 NoDevice 禁止屏幕操作，只有模拟器内固定算式。额外点屏验证只在预览引擎、独立 Debug 模拟器工程显式启用。两者均保留完整签名、手机身份校验、委派队列及本机授权界面。72 的点屏测试使用原 Rust 启动器，模拟器仅替换开发者磁盘映像的文件标记。测试时至少等待 80 秒再发一单，确保经历 60 秒空闲阈值和下一次定时检查。

```sh
sim=$(xcrun simctl create VoiceOne-Background-Local com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro com.apple.CoreSimulator.SimRuntime.iOS-26-5)
xcrun simctl bootstatus "$sim" -b
probe="$tmp/standby"
VOICE_DEVICE_BUILD=simulator PHONE_ENGINE_CHANNEL=preview PHONE_STANDBY_TAP_TEST=1 \
  ios/PersonalPhone/prepare.sh "$preview_checkout" "$probe"
xcodebuild -project "$probe/VVoice.xcodeproj" -scheme VVoice -configuration Debug \
  -destination "platform=iOS Simulator,id=$sim" -derivedDataPath "$probe/DD" -jobs 3 \
  -disableAutomaticPackageResolution -skipPackageUpdates ARCHS=arm64 SWIFT_COMPILATION_MODE=incremental \
  ENABLE_TESTABILITY=YES SWIFT_OPTIMIZATION_LEVEL=-Onone COMPILER_INDEX_STORE_ENABLE=NO \
  DEBUG_INFORMATION_FORMAT=dwarf VVOICE_PUBLIC_SERVICE_URL=https://127.0.0.1:57331/voice/ build
xcrun simctl install "$sim" "$probe/DD/Build/Products/Debug-iphonesimulator/VVoice.app"
python3 ios/PersonalPhone/Tests/build-chat.py "$sim"
PHONE_SIM_RESTORE_IDLE_SECONDS=600 PHONE_SIM_OUTAGE_SECONDS=75 PHONE_SIM_ITINERARY=1 node ios/PersonalPhone/probe.mjs "$sim" "$HOME/vlab-dev/apps/v-iphone/service" --standby
xcrun simctl shutdown "$sim"
```

可选的 `PHONE_SIM_OUTAGE_SECONDS` 让回环中继暂时拒绝接入。此处持续 75 秒，期间提交的请求必须直接失败且不签名。恢复后核对后台重连及执行次数，Mac 和手机的网络设置保持不变。

按终端提示在模拟器上选择授权或停止，先试一次性授权，再启用保持连接。入口通过临时端口和临时公钥绑定，只向独立聊天测试 App 传随机登机口。聊天端在前台等待 185 秒，首次任务要求 V Voice 在后台读出两级菜单后的登机口。只接受指定模拟 App 的两个按钮，任何审批均拒绝，不调用付费模型。测试还检查断线、重复提交、语音与文字互斥、66 秒慢任务、普通冷启动、关闭后不再连接和验签公钥变化。此处重启后再等 600 秒发任务，省略 PHONE_SIM_RESTORE_IDLE_SECONDS 时默认等 15 秒。模拟器没有真机开发者磁盘映像，额外的点屏工程只在调试、无绑定、专属模拟器匹配时用模拟器 SDK 提供开发服务。仍由原执行器从前台准备系统会话、进入休眠并在下一次任务时恢复。省略 PHONE_STANDBY_TAP_TEST 和 PHONE_SIM_ITINERARY 即可只跑固定算式。不要把模拟聊天或临时中继记作真机飞书验收。

确认自动连接已关闭时，测试先等本次启动的引擎日志出现，然后检查是否连接、是否产生身份回执。单看一段时间内没有连接，可能误把慢启动当成拒绝。授权状态只在测试模拟器的进程退出后核对是否存在，避免偏好设置延迟写盘。不会输出授权值，也不读取真机数据。

## 本次从 65 覆盖的验证顺序

1. 在已约定的真机窗口内，确保没有通话、手机任务或待确认操作。用 `verify.py` 的 `--upgrade-from` 比较原包和 72 的开发签名权限、描述文件有效期、已注册设备覆盖、钥匙串、应用标识、入口、权限说明及固定的本人中继。保留 65、71 的原包和当前绑定，绝不卸载或清理数据。
2. 只覆盖 V Voice，不替换连接，不重启服务。本人在「设置 → 控制这台 iPhone」点「允许 V 操作这台 iPhone → 允许并保持连接」。确认手机任务已连接且后台接单已开启。本人签名不变时无需重新配置。首次自动化由本人在系统界面确认。
3. 解锁后切到飞书，等至少 3 分钟再由本人发送无副作用的任务。核对开始前状态、手机实际变化、唯一任务和回执。切走 10 分钟再试。另测正常打开、通话结束、网络切换和手动停用。分别记录锁屏与强退，不对这些状态承诺接单。
4. 若打断音乐、妨碍正常通话、耗电不可接受或连接不稳定，先用「停止并断开」撤销并回到仅本次允许。要退回旧包，先停止接单，再用相同签名覆盖回 65，核对原数据、登录和连接，按 65 的方式仅允许本次运行。全程无需重新切换中继。

## 切换及回退设计

1. 本地验包完成之后，若获准进入集成验证，先按 VLab 规则取得 lease。用隔离的中继、测试签名及测试设备。用物理设备验证一台手机只安装 V Voice 就能配对、开启、接单和停止。验证三个入口的同一绑定、并发互斥、离线拒绝、未授权访客、本人确认、音频和打断。不得在正式机上用测试签名试装。
2. 正式迁移另需发布授权。确认无通话、在途任务及待审批，保留可覆盖回滚的原签名包和旧中继配置，核对原 Team、应用标识、两组钥匙串、版本、账号和历史。保持原 V Voice 容器，绝不卸载重装。不导出旧 Poki 私钥、模型凭据、口令或个人内容。原 Poki 的本地历史继续留在原容器。需迁移这些内容时先单独确认。
3. 在新面板中由本人完成设备配对、模型设置并创建本机绑定。仅经可信管理通道交接 label 和 secretHash，不复制完整连接 URL。旧客户端停接单后，单次原子替换原 owner 的唯一绑定。当前带本人签名的中继会在启动时固定 label，因此需重启独立 v-iphone 服务并复核绑定，不能只等热加载。无需改 Gateway。新端要重新明确授权。不要同时放行两端，不重放未确认的任务。
4. 验收本人语音、飞书和后台 V 的无副作用任务各一次，按任务 ID 核对只执行一次。检查正常语音、实际麦克风、扬声器、打断、操作按钮、历史、已绑定账号和审批。保留旧应用直到验收通过并得到移除授权。
5. 任一步异常，停止新端并核清在途任务，恢复唯一旧绑定和原中继签名配置，重启独立 v-iphone 服务后恢复旧端。必要时同标识覆盖回原 V Voice 包，核对账号和历史。禁止修改证书、清空钥匙串、猜测密码、重复解锁或自动重试任务。

## 分发限制

此处仅做本人私用验证。Poki 的 LICENSE 是 AGPL-3.0-only，BRAND.md 单独限制美术资产。保留源码、构建脚本、改动说明和第三方告知。分发组合应用或开放给其他远程用户前，应先核实组合程序的许可、相应源码提供义务和其他依赖兼容性，必要时取得另行许可。参见 [AGPL 第 5、6、13 条](https://www.gnu.org/licenses/agpl-3.0.html) 和 [品牌规则](https://github.com/JosssphZhou/poki/blob/b15a8a7a/BRAND.md)。

该执行路径依赖开发者磁盘映像、XCTest 及私有框架。按 [Apple 审核指南 2.5.1 和 2.5.4](https://developer.apple.com/app-store/review/guidelines/#software-requirements)，不能把开发签名通过当作 TestFlight 或 App Store 准入。内置隧道还需 [Network Extensions 权限](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.networking.networkextension)。

## 73 与用量小组件

个人开发版 73 在 72 基础上更新「Relay 用量」原生扩展和共享页面，沿用同一账号、订阅、接收身份、启动器和引擎版本。仅在保持连接已经授权且系统仍允许时自动恢复。用量与执行权限分开，小组件只持有原有的只读凭据。个人开发版仍需独立生成工程和签名，不能用常规工程产物覆盖已开启手机任务的设备。回退时保留 72 同标识签名包。

## 2026-12-29 个人开发验证记录

- 已在同一台 iOS 27.2.1 手机依次覆盖 65、71、72。71 由本人主动允许保持连接。72 对应 `7da1c3de`，普通打开后自动恢复同一接收身份，未重新登记、切换绑定或改变默认模型。
- 71 在后台在线且能收到手机飞书的请求，但自动化休眠后，前一个启动器的 idle 晚于新启动器的 running 到达。四次操作或读屏分别等待约 15 秒，未成功读屏，回执为未完成。早先点屏模拟跳过了启动器，未覆盖此故障。
- 72 先在执行器休眠后由后台 V 提交任务，13.976 秒完成。本人随后在同一台手机的飞书群里再次提交 71 未完成的计算器题，V Voice 全程未切回前台。11 次读屏成功。中继记录 20.696 秒收到完成回执，飞书从发题到原题回复卡片最后更新时间为 43.738 秒，结果经独立复核。卡片更新时间不代表手机显示时刻。
- 以上均为已解锁、有线连接的单机实测。没有代发消息、拨打电话、设置自动解锁或改动平台。未验证其他群、持续数小时、断开数据线、重启后恢复、系统强退、功耗、语音冲突或锁屏用例。
- 隔离模拟器使用 72 的真实 Rust 启动器。首次保持连接及再次打开后，模拟聊天都等了至少 90 秒才发出请求。两次均确认自动化已休眠、恢复、按下两个按钮，并且前台页面随机值和返回值一致。未调用模型。主动断开、更换验签公钥后均已确认授权清除，恢复原配置也没有擅自重连。
- 另在临时目录以稳定版 0.5.7 生成 72 模拟器工程，运行与 0.5.5、0.5.7-prealpha.3210 相同的 Swift 回调专项并通过。0.5.7 与 0.5.8-prealpha.3216 在本次检出的差异只有渠道、版本两个文件。没有用后两份新源码构建完整的 72 安装包，未改默认引擎。

## 2026-12-27 个人开发验证记录

- 已安装的 65 来自 `145ce42d`。64 的六轮系统计算器真机对照均读回正确结果，10 键和最终读屏中位耗时从 6.183 秒降至 2.635 秒。65 经本人签名委派完成一笔不同算式的后台 V 任务，端到端 19.282 秒。未将按键阶段收益外推到整单或其他 App。
- 后续候选 `6c6420cb` 的 66 本地对照包和 67 未配置包通过 arm64 构建、开发签名和包隔离检查，未装到真机。稳定版与预览版均通过 7 项专项检查。预览核心全套 719 项通过，随后增加的取消和超时检查在专项套件中验证。合并宿主 XCTest 通过 139 项，按环境跳过 8 项。Voice 核心 55 项、语音服务 389 项及中继与 MCP 50 项通过。
- 独立 iOS 26.5 模拟器未安装 Poki。稳定 → 预览 → 稳定三轮均通过身份验证、语音与文字互斥、后台委派、掉线重连和撤销。只用本地临时凭据、离线固定算式与禁用设备传输的执行器。真实语音、飞书群入口、账号历史逐条核对、后台常驻和锁屏接单均不在该测试的覆盖范围。
- 保留人工升级流程并串行构建两个引擎。默认每次 Xcode 原生构建使用 3 个并行作业。调整调度后仅复核脚本语法，未重新进行整套编译。

## 2026-12-20 首版验证记录（e2b6d018，个人分支 72a89b49）

- Voice 基于 15423c53。原工程和候选均为 1.0.0 (63)，候选显示名为「V Voice · 个人测试」。这是未分配正式新版本的本地包，后续真机验证必须核对产物指纹，不能仅凭 build 号判断。未改发布登记、共享环境、生产或个人机。
- Apple Development 签名的外部通道版通过深度签名、钥匙串组和包结构核对。内置隧道版通过未签名 arm64 构建，包含 com.versa.vvoice.tunnel。现有 V Voice 描述文件没有所需网络扩展权限，未操作开发者后台。两者均未注入生产绑定。主可执行文件包含 PokiCore、PKInProcess、Rust 启动器和 Codex，应用内只有一个 WebRTC，系统可发现动作只有 Voice 原有七项。
- 本次真机包复用同源 Rust 库，链接器报告部分对象的最低系统为 27.2 或 27.3，高于工程的 26.0。开发包解包约 462 MB。安装前需按目标系统重建这些依赖并处理包体，不能由模拟器可用推断早期 iOS 兼容。
- 新建 iOS 26.5 模拟器只装 V Voice。首次无签名试验发现钥匙串不可用。补签后改用实际钥匙串，连续两次完成中继挑战、初始化、status 和撤销拒绝，跨进程重启同一身份及绑定。已核对设备面板。设备后端禁用，没有启动真实 UI 操作或模型任务。VVoiceCore 55 项及个人委派验签 XCTest 1 项通过。普通 V Voice 工程独立模拟器构建通过。

## 2026-12-20 公开上游双版本模拟器验证

- 同一 Voice 基线，独立检出公开 0.5.5 和 0.5.7-prealpha.3100，分别生成并编译 arm64 模拟器包。两份均通过结构、声明、版本、动作和依赖检查。首次预览构建被系统动作校验拦截，已移除新增的 5 个屏幕历史快捷指令并关闭 LocalHistory 启动和接收入口，保留原有 7 个 Voice 可发现动作。
- iOS 26.5 专用模拟器未装 Poki。稳定版 → 预览版 → 稳定版不卸载覆盖，三次均通过签名握手、初始化、状态、带签名的算式任务和撤销拒绝。重放、篡改和调用方自带签名均被拒绝。两次更换版本都保留钥匙串身份、连接凭据和容器测试文件。独立验签 XCTest 1 项通过。错误通道、错误源码版本和跨版本复用生成目录均被拒绝。
- 这次未重做真机签名或安装，未访问线上、真实账号、真实屏幕或模型。签名任务验到 AskPoki，后续执行使用固定算式。未验收真实的三入口、开发者服务、配对、账号历史、锁屏或语音。模拟器构建仍有上游 Swift 并发和桥接头弃用警告。首次记录中的真机签名结论仅适用于首版。

## 74 与小组件刷新

沿用 73 的手机执行器及签名权限。升级后打开 V Voice 一次即可请求刷新已有的「Relay 用量」小组件。点击右上角刷新按钮也可重新获取最近一次定时采集的读数，不打开 App 或拨号。读数时间可在中号和大号标题栏查看。刷新不会更改绑定、触发上游采集或发起手机任务。
