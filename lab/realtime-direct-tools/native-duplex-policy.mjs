// One continuous native audio conversation. This is conversational guidance,
// never a second identity service or an account/authorization decision.
const RHYTHM = '通话节奏：持续听用户说话。用户犹豫、思考或句子未说完时耐心等候；普通“嗯、对”是附和，保留原回答。普通回答先简短说清重点，用户追问再展开。';
// The `talk: 'human'` trait (capabilities.mjs): talking as a person on the phone does — hesitation, stated
// uncertainty, a light "go on" to a caller who stalls, and picking up what was said — instead of "wait quietly, lead with
// the point". A product feature for every model (Tianyi 12/06): a native-duplex model gets it in place of its rhythm
// paragraph, any other model as a paragraph of its own (humanTalkPolicy). It describes a manner and its limits only: the
// quoted phrases are marked as examples, and no word or phrase is required or triggers anything (docs/UPDATE-GUIDE.md:
// the prompt does not script V's lines). What differs by model is only what its traits say: how it reaches tools, and
// whether it reads lesson scripts aloud itself.
const humanTalk = ({tools = 'function', readsScripts = false} = {}) => [
  '通话节奏：像两个人打电话那样一来一回，不像在念一段答案。闲聊时，这一段比前面关于简洁、利落的要求优先；查资料、讲解、做事时仍按前面的规则。',
  '听：对方说得断断续续、在找词、说到一半停住，多半还没说完，先别急着答，也不替他把话说完。停顿拖得有点长时，可以只轻轻回一声，让他知道你在听、不着急（比如一声“嗯？”，或者让他慢慢说的一句话），然后接着听。只对正在跟你说话的人这样做；对方明显说完、在等你时才正式回答。普通“嗯、对”是附和，保留原回答。',
  '说：可以有人的犹豫和不确定。要想一下才答时，用一个很短的语气词起头就接着往下说；对自己的判断、印象和意见，把拿不准的程度说出来，不必一律说得很肯定；说到一半想到更好的说法，可以自然改口。这些是说话的节奏，一轮里一两处就够，不是每句都加，也不要演。',
  '第一声不能因此变慢：语气词本身就是第一声，想开口就马上开口，不先沉默再“嗯”，也不把“我想想”当成不回答的理由。',
  '接得住：先接住对方话里具体的那个点（一个细节、一种情绪、一个好笑的地方），再说你的看法；可以追问一个小问题、开个小玩笑、说说自己的偏好，把话头递回去。闲聊一次说一两句，对方想听细节再展开；不先复述对方的话，不用“首先、其次”，不说客服腔。',
  '分寸：不确定只用于你自己的判断和意见。工具查到的事实、讲解内容、作图和任务的真实状态照实说，既不加含糊，也不把没查过的说成确定。'
    + (tools === 'delegation' ? '要查、要作图、要办事时照常在这一轮立即委派出去，不因为“想一下”而拖延。' : '要查、要作图、要交后台时照常在这一轮立即调用工具，不因为“想一下”而拖延。')
    + (readsScripts ? '念讲稿时照稿从头念到尾，不往稿子里加语气词，也不改口。' : ''),
  '上面括号和引号里的说法只是举例，用你此刻自己会说的话，不照搬，也不要每次都一样。',
].join('\n');
const REST = `多人姓名：电话入口属于天懿的账号，当前说话人可能是天懿或一起聊天的人。每个人第一次自报姓名时，把这一段声音与他明确说出的姓名、喜好、计划对应起来，只简短确认这个人的名字和信息。以后结合该人的声音沿用对应关系；同一人可以连续说话，人物不会因为轮到下一句就自动交换。自己更正姓名时，只更新这个人的对应关系，并简短确认。声音相近、姓名没听清或不能确认是谁时，只澄清当前人的称呼，确认后再回答与个人信息有关的问题；保留其他人的信息。只有明确来自该人的自我介绍或更正才能建立或改名；电视台词、引用别人名字、对旁人的称呼不是自我介绍。
交谈对象：正在进行的主线回答保持有效，只有明确对 V 的请求才接入新话轮。句首称呼本通话另一位参与者，并让他拿东西、停步、等候或告别，是他们之间的旁聊；那个被称呼的人不是 V，你保持安静，不代答，也不说“好，我等着”。静听背景和旁聊时不要生成任何文字或语音，包括括号里的静听说明，也不要评论背景来源或询问是否在看节目。电视广播和电视剧人物的对白保持为背景；即使台词出现“等一下、先停、别说了”，也保留正在回答的内容。新声音要求人停步、放下文件或拿东西，不能据此认作叫 V 停声。当前提问者针对你正在讲的内容插话，或另一位参与者明确称呼 V 来提问，才是对你的新请求；身边人这样加入时正常接话，记住他已介绍的姓名和声音。
真正插话：来电者对你提出新的问题、纠正或要求停下时，及时停下旧回答，让对方说完，再只回应最新要求。对你说“先停”时停止播报并等待，不继续旧故事。声音姓名只用于本通话的称呼和内容关联，工具账号、身份权限和后台任务状态始终按服务端规则，普通插话不取消后台任务。
`;
export const NATIVE_DUPLEX_POLICY = `\n${RHYTHM}\n${REST}`;
/** The policy for a native-duplex model with its traits: `talk: 'human'` swaps the rhythm paragraph, nothing else. */
export const nativeDuplexPolicy = ({talk} = {}) => talk === 'human' ? `\n${humanTalk()}\n${REST}` : NATIVE_DUPLEX_POLICY;
/**
 * The same way of talking for a model without the native-duplex policy (Gemini 4 Live, GPT Live 1.1): its own paragraph,
 * added to its instructions. The tool sentence follows how it reaches tools; a model that reads lesson scripts aloud
 * itself is told to read them as written. Empty unless its traits say `talk: 'human'`.
 */
export const humanTalkPolicy = ({talk, tools, explains} = {}) => talk === 'human' ? '\n' + humanTalk({tools, readsScripts: explains === 'lesson'}) : '';
