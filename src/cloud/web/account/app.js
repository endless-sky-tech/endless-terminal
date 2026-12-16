const $ = id => document.getElementById(id);
const words = {
  zh: { title:'你的设备，随时连接。', subtitle:'一个账号，管理你的设备与连接。', refresh:'刷新', logout:'退出', welcome:'登录你的账号', loginHint:'在本页完成注册或登录；设备会在 Terminal 登录后自动加入账号。', login:'登录', register:'创建账号', signupTitle:'注册成功', viewAccount:'查看我的账号', username:'账号', password:'密码', confirmPassword:'确认密码', registrationComplete:'打开 Terminal 菜单栏“平台 → 账号”，使用新账号登录，当前设备会自动加入。', plans:'会员套餐', paymentHint:'月卡 / 年卡由你手动续费。金额、币种和可用支付方式在购买页面显示。', devices:'我的设备', pairHint:'在 Terminal 菜单栏“平台 → 账号”登录，本机将自动加入账号。', deviceCount:'设备', channels:'并发通道', relay:'中继', yes:'包含', no:'不包含', buy:'购买 / 续费', expiry:'有效期至', free:'免费权益', online:'在线', offline:'离线', empty:'还没有绑定设备。', release:'解除绑定', releaseHint:'解除绑定会断开云端连接；再次绑定请在 Terminal 菜单栏“平台 → 账号”重试添加本机。继续？', paidHint:'支付完成后返回本页，点击刷新更新会员权益。' },
  en: { title:'Your devices. Always within reach.', subtitle:'One account for your devices and connections.', refresh:'Refresh', logout:'Sign out', welcome:'Sign in to your account', loginHint:'Register or sign in here. Sign in to Terminal to add your device automatically.', login:'Sign in', register:'Create account', signupTitle:'Your account is ready', viewAccount:'View my account', username:'Account', password:'Password', confirmPassword:'Confirm password', registrationComplete:'Open Platform → Account in the Terminal menu bar and sign in with your new account. This device will be added automatically.', plans:'Membership plans', paymentHint:'Monthly and annual memberships renew manually. Prices, currencies and payment methods appear at checkout.', devices:'My devices', pairHint:'Open Platform → Account in the Terminal menu bar and sign in to add your device automatically.', deviceCount:'Devices', channels:'Concurrent channels', relay:'Relay', yes:'Included', no:'Not included', buy:'Purchase / Renew', expiry:'Valid until', free:'Free allowance', online:'Online', offline:'Offline', empty:'No devices bound yet.', release:'Unbind', releaseHint:'Unbinding disconnects cloud access. To add it again, retry from Platform → Account in the Terminal menu bar. Continue?', paidHint:'Return here after payment and refresh to update your membership.' },
};
const errors = {
  USERNAME_TAKEN:['这个账号已注册，请直接登录。','This account exists. Please sign in.'], SIGNUP_DENIED:['注册未成功，请检查账号及密码要求。','Registration denied. Check your account and password.'], INVALID_REQUEST:['请检查账号格式、密码长度和确认密码。','Check your account format and password confirmation.'],
  AUTH_FAILED:['请重新登录。','Please sign in again.'], PAIRING_FAILED:['配对信息无效或已过期，请检查本机显示的配对码。','Invalid or expired pairing code. Check the local Terminal.'], IDENTITY_UNAVAILABLE:['账号服务暂时不可用，请稍后重试。','Identity service unavailable. Try again later.'], MEMBERSHIP_UNAVAILABLE:['会员服务暂时不可用，请稍后重试。','Membership service unavailable. Try again later.'], LOGIN_EXPIRED:['授权已过期，请重新登录。','Authorization expired. Please sign in again.'], LOGIN_DENIED:['账号或密码不正确。','Incorrect account or password.'], RATE_LIMITED:['操作过于频繁，请稍后重试。','Too many requests. Try again later.'], INVALID_CSRF:['会话已更新，请刷新后重试。','Session changed. Refresh and retry.'], DEVICE_ALREADY_CLAIMED:['该设备已绑定。','Device already bound.'],
};
Object.assign(words.zh, { clients: '已授权的客户端', clientsHint: '这里是可连接你设备的电脑。撤销后会立即断开，重新访问需要再次登录授权。', revoke: '撤销访问', revoked: '已撤销', noClients: '在操作电脑上使用 CLI 登录后，会显示在这里。', revokeHint: '撤销此客户端的访问并立即断开连接？' });
Object.assign(words.en, { clients: 'Authorized clients', clientsHint: 'These computers can connect to your devices. Revoking access disconnects them immediately and requires a new login.', revoke: 'Revoke access', revoked: 'Revoked', noClients: 'Sign in to the CLI on your computer to authorize it.', revokeHint: 'Revoke this client and disconnect it now?' });
let language = localStorage.getItem('membership-language') === 'en' ? 'en' : 'zh';
let csrf = '', account, plans = [], paymentsEnabled = false, signupComplete = false, busy = false, submitting = false;
let registering = new URLSearchParams(location.search).get('register') === '1';
const t = key => words[language][key] ?? key;
function message(value='') { $('message').textContent=value; }
async function api(path, body, method='GET') {
  const response=await fetch(`/api/account/${path}`, { method, credentials:'same-origin', headers:{ ...(body ? {'Content-Type':'application/json'}:{}), ...(csrf ? {'X-CSRF-Token':csrf}:{}) }, ...(body ? {body:JSON.stringify(body)}:{}) });
  const result=await response.json();
  if (!response.ok) throw new Error(errors[result.error]?.[language === 'zh' ? 0 : 1] ?? result.error ?? `HTTP ${response.status}`);
  return result;
}
function element(tag,text,className) { const node=document.createElement(tag); node.textContent=text; if(className)node.className=className;return node; }
function render() {
  document.documentElement.lang=language==='zh'?'zh-CN':'en';
  document.querySelectorAll('[data-i18n]').forEach(node=>node.textContent=t(node.dataset.i18n));
  $('language').textContent=language==='zh'?'English':'中文';
  $('signup-hint').hidden=!registering;
  $('signup-hint').textContent=language==='zh'?'3–64 位，以字母或数字开头，可含 _ . -。':'3–64 characters. Start with a letter or number; you can also use _ . -.';
  $('signup-password-hint').hidden=!registering;
  $('signup-password-hint').textContent=language==='zh'?'8–128 个字符。':'8–128 characters.';
  document.querySelector('[data-i18n="loginHint"]').textContent=language==='zh'
    ? (registering?'创建账号后，回到 Terminal 登录即可添加设备。':'登录后查看你的设备和免费额度。')
    : (registering?'Create your account, then sign in to Terminal to add your device.':'Sign in to see your devices and free allowance.');
  document.querySelector('#login-panel h2').textContent=t(registering?'register':'welcome');
  $('auth-username').maxLength=registering?64:128;
  if(registering)$('auth-username').pattern='[A-Za-z0-9][A-Za-z0-9_.-]{2,63}';else $('auth-username').removeAttribute('pattern');
  $('auth-password').maxLength=registering?128:4096;
  $('confirm-row').hidden=!registering; $('auth-confirm').required=registering;
  $('auth-password').autocomplete=registering?'new-password':'current-password';
  $('auth-password').minLength=registering?8:1;
  $('login').textContent=submitting ? (language==='zh' ? (registering?'正在创建…':'正在登录…') : (registering?'Creating account…':'Signing in…')) : t(registering?'register':'login');
  for (const id of ['login', 'switch-auth', 'refresh', 'logout']) $(id).disabled=busy;
  $('auth-form').setAttribute('aria-busy', String(submitting));
  $('switch-auth').textContent=language==='zh'?(registering?'已有账号？登录':'没有账号？注册'):(registering?'Already registered? Sign in':'Create an account');
  const authenticated=account?.authenticated===true;
  $('login-panel').hidden=authenticated; $('member-panel').hidden=!authenticated||signupComplete; $('devices-panel').hidden=!authenticated||signupComplete; $('logout').hidden=!authenticated;
  $('registration-complete').hidden=!authenticated||!signupComplete;
  $('plans-panel').hidden=!authenticated||signupComplete||!paymentsEnabled||!plans.length;
  $('clients-panel').hidden=!authenticated||signupComplete;
  $('plans').replaceChildren();
  for(const plan of paymentsEnabled ? plans : []) {
    const card=element('article','','card');card.append(element('h3',plan.label),element('p',`${t('relay')}: ${plan.relayMonthlyBytes === null ? (language === 'zh' ? '不限额' : 'unlimited') : (plan.relayMonthlyBytes / 1048576).toFixed(0) + ' MiB / month'}`));
    const link=element('a',t('buy'),'buy');link.href=plan.checkoutUrl;link.target='_blank';link.rel='noopener noreferrer';link.addEventListener('click',()=>message(t('paidHint')));card.append(link);
    $('plans').append(card);
  }
  if(!authenticated)return;
  const {member,usage,devices}=account;
  $('clients').replaceChildren();
  if(!account.clients?.length)$('clients').append(element('p',t('noClients'),'muted'));
  for(const client of account.clients??[]){
    const row=element('div','','device'),info=element('div','');
    info.append(element('strong',client.name),element('p',new Date(client.createdAt).toLocaleString(language==='zh'?'zh-CN':'en')));
    const revoke=element('button',t(client.revokedAt?'revoked':'revoke'));revoke.type='button';revoke.disabled=Boolean(client.revokedAt)||busy;
    revoke.addEventListener('click',()=>action(async()=>{if(!confirm(t('revokeHint')))return;await api(`clients/${client.id}`,undefined,'DELETE');await load();}));
    row.append(info,revoke);$('clients').append(row);
  }
  $('member-name').textContent=member.displayName; $('plan').textContent=member.planId==='free'?t('free'):member.planLabel;
  $('expiry').textContent=member.subscriptionEndsAt?`${t('expiry')}: ${new Date(member.subscriptionEndsAt).toLocaleString(language==='zh'?'zh-CN':'en')}`:t('free');
  $('device-usage').textContent=`${t('deviceCount')}: ${usage.devices}`;
  $('channel-usage').textContent=`${t('channels')}: ${usage.channels}`;
  const relay = usage.relay;
  if (relay) {
    const amount = `${(relay.usedBytes / 1048576).toFixed(1)} / ${relay.limitBytes === null ? (language === 'zh' ? '不限额' : 'unlimited') : (relay.limitBytes / 1048576).toFixed(0) + ' MiB'}`;
    $('relay-usage').textContent = `${language === 'zh' ? '本月中继流量' : 'Monthly relay traffic'}: ${amount}`;
  }
  const nearQuota = (relay && relay.limitBytes !== null && relay.usedBytes >= relay.limitBytes * 0.8);
  $('upgrade-hint').textContent = nearQuota ? (language === 'zh'
    ? `需要更多中继流量时，可选择更高额度。直连不计流量。${paymentsEnabled ? '查看下方会员套餐。' : '购买暂未开放；现有连接继续运行。'}`
    : `Choose a larger relay traffic allowance. Direct connections do not count. ${paymentsEnabled ? 'See the plans below.' : 'Purchases are not available yet. Existing connections continue.'}`) : '';
  $('devices').replaceChildren();
  if(!devices.length)$('devices').append(element('p',t('empty'),'muted'));
  for(const device of devices){
    const row=element('div','','device'),info=element('div','');info.append(element('strong',device.name),element('p',t(device.online?'online':'offline')));
    const remove=element('button',t('release'));remove.type='button';remove.addEventListener('click',()=>action(async()=>{if(!confirm(t('releaseHint')))return;await api(`devices/${device.deviceId}`,undefined,'DELETE');await load();}));row.append(info,remove);$('devices').append(row);
  }
}
async function load(){ const result=await api('me');account=result;csrf=result.csrfToken??'';render(); }
async function action(task){
  if(busy)return;
  busy=true;message();render();
  try{await task();}catch(error){message(error.message);}
  finally{busy=false;submitting=false;render();}
}
$('language').addEventListener('click',()=>{language=language==='zh'?'en':'zh';localStorage.setItem('membership-language',language);render();});
$('refresh').addEventListener('click',()=>action(load));
$('logout').addEventListener('click',()=>action(async()=>{await api('logout',{},'POST');account=undefined;csrf='';signupComplete=false;render();}));
$('view-account').addEventListener('click',()=>{signupComplete=false;message();render();$('member-name').tabIndex=-1;$('member-name').focus();});
$('switch-auth').addEventListener('click',()=>{registering=!registering;$('auth-password').value='';$('auth-confirm').value='';message();render();});
$('auth-form').addEventListener('submit',event=>{
  event.preventDefault();
  if(busy)return;
  const username=$('auth-username').value.trim(), password=$('auth-password').value, confirmPassword=$('auth-confirm').value;
  const signup=registering;
  // 本地校验不清空已填写的内容，让用户只修正出错字段。
  if(signup&&password!==confirmPassword){
    message(language==='zh'?'两次密码不一致，请修改确认密码。':'Passwords do not match. Check the confirmation.');
    $('auth-confirm').focus();return;
  }
  $('auth-password').value='';$('auth-confirm').value='';submitting=true;
  void action(async()=>{
    const result=await api(signup?'register':'login/password',signup?{username,password,confirmPassword}:{username,password,kind:'browser'},'POST');
    csrf=result.csrfToken;signupComplete=signup;await load();
    if(signup){$('registration-complete').tabIndex=-1;$('registration-complete').focus();}
  });
});
render();
void action(async()=>{await load();const offers=await api('plans');plans=offers.plans;paymentsEnabled=offers.paymentsEnabled===true;render();});
