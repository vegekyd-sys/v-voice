import {useState} from 'react';
import {Icon} from './ui.jsx';

// Replays of the three synthetic trial utterances. No microphone, model API,
// billing request or call is started by visiting or switching these views.
const examples = [
  ['打个招呼', '你好呀，终于接通了，好久不见！', '倾耳招呼'],
  ['想聊聊', '我努力了三个月的项目今天被取消了，特别难受。你先听我说说好吗？', '托腮陪伴'],
  ['分享喜讯', '太好了！我的个人作品刚拿到了一等奖！我特别开心！', '一起庆祝'],
];

export function Phones({data, notify, wave}) {
  const [chosen, select] = useState(data.looks[0].id);
  const [example, show] = useState(0);
  const [copyFailed, fallback] = useState(false);
  const [missing, setMissing] = useState(null);
  const active = data.looks.find(role => role.id === chosen) ?? data.looks[0];
  const image = active.samples?.[example] ?? active.home;
  const name = active.samples ? examples[example][2] : '静态头像';
  const available = data.account.supported.includes('reactions');
  const url = new URL(active.phone, location.origin).href;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      notify('链接已复制，可在飞书中打开');
      fallback(false);
    } catch {
      fallback(true);
    }
  };
  return (
    <main className="phoneTrial">
      <div className="trialHeading">
        <h1>电话体验</h1>
        <span>预览不拨号，不扣积分</span>
      </div>
      <div className="trialBody">
        <div className="trialChooser" role="group" aria-label="选择电话配置">
          {data.looks.map(role => (
            <button
              key={role.id}
              aria-pressed={role.id === active.id}
              onClick={() => {
                select(role.id);
                fallback(false);
              }}
            >
              <img src={role.home} alt="" width="34" height="34" />
              {role.label}
            </button>
          ))}
        </div>
        <figure className="trialPortrait">
          {wave}
          {missing === image ? (
            <button onClick={() => setMissing(null)}>重新加载头像</button>
          ) : (
            <img key={image} src={image} alt={active.name + ' · ' + name} onError={() => setMissing(image)} />
          )}
          <figcaption aria-live="polite">
            <strong>{active.name}</strong>
            {name}
          </figcaption>
        </figure>
        <section className="trialScript" aria-label="对话示例">
          <p className="trialQuote" aria-live="polite">
            “{examples[example][1]}”
          </p>
          <div className="trialExamples" role="group" aria-label="选择示例对话">
            {examples.map(([label], index) => (
              <button key={label} aria-pressed={index === example} onClick={() => show(index)}>
                {label}
              </button>
            ))}
          </div>
          <p className="trialExplanation">
            {active.samples
              ? available
                ? '这是云端为示例对话选出的表情。实际通话时，表情会随对话变化，费用计入通话详单。'
                : '这是预先选好的示例。当前租户尚未开通云端表情判断。'
              : '通话时一直使用这张头像，不调用表情判断，也不产生表情费用。'}
          </p>
          <div className="trialActions">
            <a className="button primary" href={active.phone} target="_blank" rel="noreferrer">
              <Icon name="phone" />
              打开网页电话
            </a>
            <button onClick={copy}>
              <Icon name="copy" />
              复制飞书链接
            </button>
          </div>
          {copyFailed && <input aria-label="飞书电话链接" readOnly value={url} onFocus={e => e.target.select()} />}
          <p className="trialNote">
            入口共用本站飞书身份和试用积分。打开后需手动拨号。此浏览器会记住选择 30 分钟。
          </p>
        </section>
      </div>
    </main>
  );
}
