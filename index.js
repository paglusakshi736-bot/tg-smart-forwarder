require('dotenv').config();
const express = require('express');
const https = require('https');
const http = require('http');
const { Telegraf, Markup } = require('telegraf');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');
const fs = require('fs-extra');
const path = require('path');

const {
  connectDB,
  User,
  Setting,
  Channel,
  ReservedTask,
  FailedPost,
  Catalog
} = require('./database');
const {
  getOwnerLiveStatus,
  requestSkipCurrentFile,
  requestUngroupCurrent,
  processMessageGroup,
  runOwnerBackgroundWorker,
  downloadAndUploadRestricted,
  saveToVaultAndCatalog
} = require('./engine');
const { buildFinalCaption } = require('./utils');

const API_ID = Number(process.env.API_ID);
const API_HASH = process.env.API_HASH;
const BOT_TOKEN = process.env.BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_ID);
const MONGO_URI = process.env.MONGO_URI;
const PUBLIC_MODE = process.env.PUBLIC_MODE === 'true';

const userClients = new Map();
const bot = new Telegraf(BOT_TOKEN);
const wizardState = new Map();
const pendingLogins = new Map();

const app = express();
const PORT = process.env.PORT || 3000;
app.get('/', (req, res) => res.send('🚀 Smart Auto-Forwarder Pro v5.0 चालू है!'));
app.listen(PORT, () => {
  console.log(`🌐 Web Server पोर्ट ${PORT} पर चालू है`);

  const selfUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
  if (selfUrl) {
    setInterval(() => {
      const clientLib = selfUrl.startsWith('https') ? https : http;
      clientLib
        .get(selfUrl, (res) => {
          console.log(`🔄 Self-Ping सफल (Status: ${res.statusCode})`);
        })
        .on('error', (err) => {
          console.error('⚠️ Self-Ping Error:', err.message);
        });
    }, 10 * 60 * 1000);
  }
});

async function checkAccess(ctx, next) {
  const uid = String(ctx.from?.id || '');
  if (!uid) return;
  if (uid === OWNER_ID) return next();
  if (!PUBLIC_MODE) {
    return ctx.reply('⛔ यह बॉट अभी केवल Owner के लिए सक्रिय है।');
  }
  const user = await User.findOne({ ownerId: uid });
  if (!user || !user.isApproved) {
    return ctx.reply('🔒 आपका अकाउंट अप्रूव नहीं है। कृपया Owner से संपर्क करें।');
  }
  return next();
}

bot.use(checkAccess);

const liveAlbumBuffer = new Map();

async function startUserClient(ownerId, sessionString) {
  if (!sessionString) return null;
  if (userClients.has(ownerId)) {
    try { await userClients.get(ownerId).disconnect(); } catch (e) {}
  }

  const client = new TelegramClient(new StringSession(sessionString), API_ID, API_HASH, {
    connectionRetries: 50,
    retryDelay: 2000,
    autoReconnect: true,
    timeout: 30,
    requestRetries: 5,
    useWSS: false
  });

  await client.connect();
  userClients.set(ownerId, client);
  console.log(`✅ [${ownerId}] Userbot सफलतापूर्वक लॉग-इन हो गया!`);

  client.addEventHandler(async (event) => {
    try {
      const msg = event.message;
      if (!msg || !msg.chatId) return;

      const chatIdStr = msg.chatId.toString();
      const matchedChannels = await Channel.find({
        ownerId,
        sourceId: chatIdStr,
        isPaused: false,
        futureFilter: { $ne: 'off' }
      });

      if (!matchedChannels || matchedChannels.length === 0) return;

      if (msg.groupedId) {
        const key = `${ownerId}_${chatIdStr}_${msg.groupedId.toString()}`;
        if (!liveAlbumBuffer.has(key)) {
          liveAlbumBuffer.set(key, []);
          setTimeout(async () => {
            const albumMsgs = liveAlbumBuffer.get(key) || [];
            liveAlbumBuffer.delete(key);
            if (albumMsgs.length > 0) {
              for (const chDoc of matchedChannels) {
                await handleLiveForChannel(client, ownerId, chDoc, albumMsgs);
              }
            }
          }, 1800);
        }
        liveAlbumBuffer.get(key).push(msg);
      } else {
        for (const chDoc of matchedChannels) {
          await handleLiveForChannel(client, ownerId, chDoc, [msg]);
        }
      }
    } catch (err) {
      console.error('Live Event Error:', err.message);
    }
  }, new NewMessage({}));

  runOwnerBackgroundWorker(ownerId, (id) => userClients.get(id));
  return client;
}

async function handleLiveForChannel(client, ownerId, chDoc, messages) {
  const recentTargetMsgs = await client.getMessages(chDoc.targetId, { limit: 1 });
  const latestTargetId = recentTargetMsgs?.[0]?.id || null;
  const needHeader = !chDoc.lastTargetMsgId || latestTargetId !== chDoc.lastTargetMsgId;

  await processMessageGroup({
    client,
    ownerId,
    channelDoc: chDoc,
    messages,
    filterRule: chDoc.futureFilter || 'all',
    isOldPass1: false,
    needHeader
  });
}

bot.start(async (ctx) => {
  const uid = String(ctx.from.id);
  await Setting.findOneAndUpdate({ ownerId: uid }, { $setOnInsert: { ownerId: uid } }, { upsert: true });
  const isConnected = userClients.has(uid);

  const menuText =
    `🤖 Smart Auto-Forwarder Pro v5.0\n` +
    `📡 Userbot स्टेटस: ${isConnected ? '🟢 Connected' : '🔴 Not Logged In (/login दबाएं)'}\n\n` +
    `📌 मुख्य कमांड्स:\n` +
    `• /login — अपने टेलीग्राम अकाउंट से इन-ऐप OTP लॉग-इन करें\n` +
    `• /add — नया Source और Target चैनल जोड़ें\n` +
    `• /replace — कैप्शन में शब्द बदलने (Find & Replace) के नियम सेट करें\n` +
    `• /manage — जुड़े हुए चैनलों को देखें और एडिट करें\n` +
    `• /status — लाइव प्रोग्रेस और डाउनलोड % देखें\n` +
    `• /failed — रुकी हुई या बड़ी फ़ाइलों को देखें/री-ट्राई करें\n` +
    `• /setfooter — Main/Backup लिंक और Blacklist शब्द सेट करें\n` +
    `• /setbackup — प्राइवेट Backup Vault चैनल जोड़ें\n` +
    `• /export_backup — डेटाबेस की JSON बैकअप फ़ाइल डाउनलोड करें\n` +
    `• /reindex — Target चैनल से डेटाबेस दोबारा तैयार करें\n` +
    `• /stopall और /startall — पूरे सिस्टम को रोकें या चालू करें`;

  await ctx.reply(menuText);
});

bot.command('login', async (ctx) => {
  const uid = String(ctx.from.id);
  wizardState.set(uid, { step: 'login_phone' });
  await ctx.reply(
    '📱 Userbot लॉग-इन शुरू\n\nकृपया अपना सेकेंडरी टेलीग्राम मोबाइल नंबर देश के कोड के साथ भेजें (जैसे: +919876543210):'
  );
});

bot.command('add', async (ctx) => {
  const uid = String(ctx.from.id);
  if (!userClients.has(uid)) {
    return ctx.reply('⚠️ पहले /login कमांड भेजकर अपना टेलीग्राम अकाउंट कनेक्ट करें!');
  }
  wizardState.set(uid, { step: 'source' });
  await ctx.reply(
    '1️⃣ Source Channel / Group की ID (जैसे -100123456789) या पब्लिक @username भेजें:\n(ध्यान रहे: आपका सेकेंडरी अकाउंट उस चैनल में जॉइन होना चाहिए)'
  );
});

bot.command('setfooter', async (ctx) => {
  const uid = String(ctx.from.id);
  wizardState.set(uid, { step: 'footer_main' });
  await ctx.reply('🔗 अपना Main Channel Link या @username भेजें (हटाने के लिए none लिखें):');
});

bot.command('setbackup', async (ctx) => {
  const uid = String(ctx.from.id);
  if (uid !== OWNER_ID) return ctx.reply('⛔ यह सुविधा केवल Owner के लिए है।');
  wizardState.set(uid, { step: 'backup_vault' });
  await ctx.reply('🔐 अपने Private Backup Vault Channel की ID भेजें (जैसे -100987654321):');
});

bot.command('approve', async (ctx) => {
  if (String(ctx.from.id) !== OWNER_ID) {
    return ctx.reply('⛔ यह कमांड केवल Owner के लिए है।');
  }
  const targetId = ctx.message.text.split(' ')[1];
  if (!targetId) {
    return ctx.reply('⚠️ सही तरीका: /approve <user_id>\nउदाहरण: /approve 123456789');
  }
  try {
    await User.findOneAndUpdate(
      { ownerId: String(targetId) },
      { ownerId: String(targetId), isApproved: true, plan: 'free' },
      { upsert: true, new: true }
    );
    return ctx.reply(`✅ यूज़र ${targetId} को अप्रूव कर दिया गया है! अब वे बॉट यूज़ कर सकते हैं।`);
  } catch (err) {
    return ctx.reply(`❌ एरर: ${err.message}`);
  }
});
bot.command('setuserbackup', async (ctx) => {
  if (String(ctx.from.id) !== OWNER_ID) {
    return ctx.reply('⛔ यह कमांड केवल Owner के लिए है।');
  }

  const args = ctx.message.text.trim().split(/\s+/);
  const targetUserId = args[1];
  const vaultChannelId = args[2];

  if (!targetUserId || !vaultChannelId) {
    return ctx.reply(
      '⚠️ सही तरीका: /setuserbackup <user_id> <channel_id>\n' +
      'उदाहरण: /setuserbackup 6254002212 -1001234567890'
    );
  }

  try {
    await Setting.findOneAndUpdate(
      { ownerId: String(targetUserId) },
      { $set: { backupVaultId: String(vaultChannelId) } },
      { upsert: true, new: true }
    );
    return ctx.reply(
      `✅ यूज़र ${targetUserId} के लिए Backup Vault Channel सेट हो गया:\n${vaultChannelId}`
    );
  } catch (err) {
    return ctx.reply(`❌ एरर: ${err.message}`);
  }
});


bot.command('replace', async (ctx) => {
  const uid = String(ctx.from.id);
  const settings = await Setting.findOneAndUpdate(
    { ownerId: uid },
    { $setOnInsert: { ownerId: uid } },
    { upsert: true, new: true }
  );

  const rules = settings.replaceRules || [];
  let text = `✏️ *Caption Find & Replace (केवल आपके अकाउंट के लिए)*\n\n`;
  if (rules.length === 0) {
    text += 'अभी कोई भी Replace Rule सेट नहीं है।\n';
  } else {
    rules.forEach((r, idx) => {
      text += `${idx + 1}. \`${r.target}\`  ➡️  \`${r.replacement || '(हटा दें)'}\`\n`;
    });
  }

  const buttons = [
    [Markup.button.callback('➕ नया Rule जोड़ें', 'rep_add')],
    ...(rules.length > 0 ? [[Markup.button.callback('🗑 सभी Rules साफ करें', 'rep_clear')]] : [])
  ];

  await ctx.reply(text, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard(buttons)
  });
});

bot.action('rep_add', async (ctx) => {
  const uid = String(ctx.from.id);
  wizardState.set(uid, { step: 'replace_rule' });
  await ctx.answerCbQuery();
  await ctx.reply(
    '📝 नया नियम इस फॉर्मेट में भेजें:\n\n' +
    '`पुरान_शब्द -> नया_शब्द`\n\n' +
    'उदाहरण:\n' +
    '• `MyOldTag -> MyNewTag`\n' +
    '• अगर किसी शब्द को सिर्फ हटाना है: `PromoWord ->`',
    { parse_mode: 'Markdown' }
  );
});

bot.action('rep_clear', async (ctx) => {
  const uid = String(ctx.from.id);
  await Setting.updateOne({ ownerId: uid }, { $set: { replaceRules: [] } });
  await ctx.answerCbQuery('सभी Replace Rules हटा दिए गए!');
  await ctx.editMessageText('✅ आपके अकाउंट के सभी Replace Rules साफ़ कर दिए गए हैं।');
});

bot.on('text', async (ctx, next) => {
  const uid = String(ctx.from.id);
  const state = wizardState.get(uid);
  if (!state || ctx.message.text.startsWith('/')) return next();

  const text = ctx.message.text.trim();
  const client = userClients.get(uid);

  try {
    if (state.step === 'login_phone') {
      const phone = text.replace(/\s+/g, '');
      await ctx.reply('⏳ Telegram को OTP भेजने का अनुरोध किया जा रहा है...');

      const tempClient = new TelegramClient(new StringSession(''), API_ID, API_HASH, {
        connectionRetries: 5
      });
      await tempClient.connect();

      const { phoneCodeHash } = await tempClient.sendCode(
        { apiId: API_ID, apiHash: API_HASH },
        phone
      );

      pendingLogins.set(uid, { tempClient, phone, phoneCodeHash });
      state.step = 'login_otp';
      return ctx.reply(
        '📩 आपके टेलीग्राम ऐप पर 5 अंकों का OTP कोड आया होगा।\n\n' +
        '⚠️ ज़रूरी: कोड को स्पेस लगाकर भेजें (जैसे अगर कोड 12345 है, तो 1 2 3 4 5 लिखकर भेजें):'
      );
    }

    if (state.step === 'login_otp') {
      const loginData = pendingLogins.get(uid);
      if (!loginData) return ctx.reply('❌ लॉग-इन सेशन समाप्त हो गया, /login दोबारा दबाएं।');

      const code = text.replace(/\s+/g, '');
      try {
        await loginData.tempClient.invoke(
          new (require('telegram').Api.auth.SignIn)({
            phoneNumber: loginData.phone,
            phoneCodeHash: loginData.phoneCodeHash,
            phoneCode: code
          })
        );

        const sessionStr = loginData.tempClient.session.save();
        await User.findOneAndUpdate(
          { ownerId: uid },
          { ownerId: uid, sessionString: sessionStr, isApproved: true, plan: uid === OWNER_ID ? 'owner' : 'free' },
          { upsert: true }
        );

        pendingLogins.delete(uid);
        wizardState.delete(uid);
        await startUserClient(uid, sessionStr);

        return ctx.reply('🎉 लॉग-इन सफल हो गया! अब आप /add दबाकर चैनल जोड़ सकते हैं!');
      } catch (err) {
        if (err.message && err.message.includes('SESSION_PASSWORD_NEEDED')) {
          state.step = 'login_2fa';
          return ctx.reply('🔐 कृपया अपना Two-Step Verification (2FA) पासवर्ड भेजें:');
        }
        throw err;
      }
    }

    if (state.step === 'login_2fa') {
      const loginData = pendingLogins.get(uid);
      if (!loginData) return ctx.reply('❌ सेशन समाप्त हो गया, /login दोबारा दबाएं।');

      await loginData.tempClient.signInWithPassword(
        { apiId: API_ID, apiHash: API_HASH },
        { password: async () => text, onError: (e) => { throw e; } }
      );

      const sessionStr = loginData.tempClient.session.save();
      await User.findOneAndUpdate(
        { ownerId: uid },
        { ownerId: uid, sessionString: sessionStr, isApproved: true, plan: uid === OWNER_ID ? 'owner' : 'free' },
        { upsert: true }
      );

      pendingLogins.delete(uid);
      wizardState.delete(uid);
      await startUserClient(uid, sessionStr);

      return ctx.reply('🎉 2FA पासवर्ड के साथ लॉग-इन सफल हो गया! अब /add दबाएं।');
    }

    if (state.step === 'source') {
      if (!client) return ctx.reply('❌ Userbot कनेक्ट नहीं है। कृपया /login करें।');
      const entity = await client.getEntity(text);
      const fullId = entity.id.toString().startsWith('-100') ? entity.id.toString() : `-100${entity.id.toString()}`;
      state.sourceId = fullId;
      state.sourceTitle = entity.title || 'Source Channel';
      state.sourceUsername = entity.username || '';
      state.step = 'header';
      return ctx.reply(`✅ Source मिला: ${state.sourceTitle}\n\n2️⃣ इस चैनल के लिए Unique Header Name क्या भेजना है? (जैसे: 🎬 Stranger Things S1)`);
    }

    if (state.step === 'header') {
      state.headerName = text;
      state.step = 'shortcode';
      return ctx.reply('3️⃣ सीक्वेंस के लिए 2 से 4 अक्षरों का Short Unique Code लिखें (जैसे: ST1 या MOV):');
    }

    if (state.step === 'shortcode') {
      state.shortCode = text.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'CH1';
      state.step = 'use_seq';
      return ctx.reply(
        `4️⃣ क्या हर पोस्ट पर सीक्वेंस नंबर (#${state.shortCode}-1, #${state.shortCode}-2...) लगाना है?`,
        Markup.inlineKeyboard([
          [Markup.button.callback('✅ हाँ, चालू करें', 'wiz_seq_yes'), Markup.button.callback('❌ नहीं, बंद रखें', 'wiz_seq_no')]
        ])
      );
    }

    if (state.step === 'target') {
      const entity = await client.getEntity(text);
      const fullId = entity.id.toString().startsWith('-100') ? entity.id.toString() : `-100${entity.id.toString()}`;
      state.targetId = fullId;
      state.step = 'old_filter';
      return ctx.reply(
        '6️⃣ पुराने डेटा (Old Posts) में से क्या-क्या उठाना है?',
        Markup.inlineKeyboard([
          [Markup.button.callback('🎥 सिर्फ़ Video', 'wiz_old_video'), Markup.button.callback('🖼 सिर्फ़ Photo', 'wiz_old_photo')],
          [Markup.button.callback('📁 सिर्फ़ File/PDF', 'wiz_old_file'), Markup.button.callback('📝 सिर्फ़ Text Msg', 'wiz_old_text')],
          [Markup.button.callback('🎥+🖼 Video + Photo', 'wiz_old_video_photo'), Markup.button.callback('📦 सब कुछ (Media+Text)', 'wiz_old_all')],
          [Markup.button.callback('⏭ पुराना Skip करें', 'wiz_old_skip')]
        ])
      );
    }

    if (state.step === 'footer_main') {
      await Setting.updateOne({ ownerId: uid }, { mainChannelLink: text === 'none' ? '' : text }, { upsert: true });
      state.step = 'footer_backup';
      return ctx.reply('🔄 अब अपना Backup Channel Link भेजें (हटाने के लिए none लिखें):');
    }

    if (state.step === 'footer_backup') {
      await Setting.updateOne({ ownerId: uid }, { backupChannelLink: text === 'none' ? '' : text });
      state.step = 'footer_blacklist';
      return ctx.reply('🚫 यदि कैप्शन से कुछ खास शब्द हटाने हैं (Blacklist), तो कॉमा लगाकर लिखें या none लिखें:');
    }

    if (state.step === 'footer_blacklist') {
      const words = text === 'none' ? [] : text.split(',').map((w) => w.trim()).filter(Boolean);
      await Setting.updateOne({ ownerId: uid }, { blacklistWords: words });
      wizardState.delete(uid);
      return ctx.reply('✅ आपका कस्टम फुटर और Blacklist शब्द सफलतापूर्वक सेव हो गए हैं!');
    }

    if (state.step === 'backup_vault') {
      await Setting.updateOne({ ownerId: uid }, { backupVaultId: text }, { upsert: true });
      wizardState.delete(uid);
      return ctx.reply(`✅ Private Backup Vault सेट हो गया: ${text}`);
    }

    if (state.step === 'custom_size') {
      const mb = parseInt(text, 10);
      if (isNaN(mb) || mb < 1) return ctx.reply('❌ कृपया सही नंबर (MB में) लिखें, जैसे 750:');
      await Channel.findByIdAndUpdate(state.channelId, { maxSizeMB: mb });
      wizardState.delete(uid);
      return ctx.reply(`✅ Custom Size Limit ${mb} MB सेट कर दी गई है!`);
    }

    if (state.step === 'replace_rule') {
      if (!text.includes('->')) {
        return ctx.reply('⚠️ गलत फॉर्मेट! कृपया `->` का इस्तेमाल करें, जैसे:\n`OldWord -> NewWord`', { parse_mode: 'Markdown' });
      }
      const [rawTarget, ...rest] = text.split('->');
      const target = rawTarget.trim();
      const replacement = rest.join('->').trim();

      if (!target) {
        return ctx.reply('⚠️ Target शब्द खाली नहीं हो सकता। दोबारा भेजें:');
      }

      await Setting.updateOne(
        { ownerId: uid },
        { $push: { replaceRules: { target, replacement } } },
        { upsert: true }
      );
      wizardState.delete(uid);
      return ctx.reply(`✅ Rule सेव हो गया!\n\`${target}\`  ➡️  \`${replacement || '(हटा दें)'}\``, { parse_mode: 'Markdown' });
    }
  } catch (err) {
    return ctx.reply(`❌ त्रुटि: ${err.message}\nकृपया सही जानकारी भेजें या दोबारा प्रयास करें।`);
  }
});

bot.action(/^wiz_seq_(yes|no)$/, async (ctx) => {
  const uid = String(ctx.from.id);
  const state = wizardState.get(uid);
  if (!state) return ctx.answerCbQuery('सेशन समाप्त हो गया, /add दोबारा चलाएं।');
  state.useSequence = ctx.match[1] === 'yes';
  state.step = 'target';
  await ctx.editMessageText('5️⃣ अब Target Channel की ID (जहाँ पोस्ट भेजनी है) या @username भेजें:');
});

bot.action(/^wiz_old_(.+)$/, async (ctx) => {
  const uid = String(ctx.from.id);
  const state = wizardState.get(uid);
  if (!state) return ctx.answerCbQuery('सेशन समाप्त हो गया।');
  state.oldFilter = ctx.match[1];
  state.step = 'future_filter';
  await ctx.editMessageText(
    '7️⃣ भविष्य में आने वाली नई पोस्ट (Live Posts) के लिए क्या नियम रखना है?',
    Markup.inlineKeyboard([
      [Markup.button.callback('🎥 सिर्फ़ Video', 'wiz_fut_video'), Markup.button.callback('🖼 सिर्फ़ Photo', 'wiz_fut_photo')],
      [Markup.button.callback('📁 सिर्फ़ File/PDF', 'wiz_fut_file'), Markup.button.callback('📝 सिर्फ़ Text Msg', 'wiz_fut_text')],
      [Markup.button.callback('🎥+🖼 Video + Photo', 'wiz_fut_video_photo'), Markup.button.callback('📦 सब कुछ (Media+Text)', 'wiz_fut_all')],
      [Markup.button.callback('🛑 लाइव बंद रखें', 'wiz_fut_off')]
    ])
  );
});

bot.action(/^wiz_fut_(.+)$/, async (ctx) => {
  const uid = String(ctx.from.id);
  const state = wizardState.get(uid);
  if (!state) return ctx.answerCbQuery('सेशन समाप्त हो गया।');
  state.futureFilter = ctx.match[1];
  state.step = 'restricted_mode';
  await ctx.editMessageText(
    '8️⃣ यदि सोर्स चैनल में Forwarding बंद (Restricted) हो, तो बॉट क्या करे?',
    Markup.inlineKeyboard([
      [Markup.button.callback('⏭ Auto-Skip (छोड़ दें)', 'wiz_res_auto_skip')],
      [Markup.button.callback('📥 Small Files Only (लिमिट तक)', 'wiz_res_small_only')],
      [Markup.button.callback('🔥 Full Download (सभी डाउनलोड)', 'wiz_res_full_download')]
    ])
  );
});

bot.action(/^wiz_res_(.+)$/, async (ctx) => {
  const uid = String(ctx.from.id);
  const state = wizardState.get(uid);
  if (!state) return ctx.answerCbQuery('सेशन समाप्त हो गया।');
  state.restrictedMode = ctx.match[1];

  const newCh = await Channel.create({
    ownerId: uid,
    sourceId: state.sourceId,
    sourceTitle: state.sourceTitle,
    sourceUsername: state.sourceUsername,
    targetId: state.targetId,
    headerName: state.headerName,
    shortCode: state.shortCode,
    useSequence: state.useSequence !== undefined ? state.useSequence : true,
    oldFilter: state.oldFilter || 'all',
    futureFilter: state.futureFilter || 'all',
    restrictedMode: state.restrictedMode,
    maxSizeMB: state.restrictedMode === 'full_download' ? 2000 : 500,
    useGrouping: true
  });

  wizardState.delete(uid);
  await ctx.editMessageText(
    `🎉 चैनल सफलतापूर्वक जुड़ गया है!\n\n` +
    `• Source: ${newCh.sourceTitle}\n` +
    `• Tag: #${newCh.shortCode}\n` +
    `• Target: ${newCh.targetId}\n` +
    `• Restricted Mode: ${newCh.restrictedMode} (Limit: ${newCh.maxSizeMB}MB)\n\n` +
    `⚙️ बैकग्राउंड कतार (Queue) अपने-आप शुरू हो गई है। प्रोग्रेस देखने के लिए /status दबाएं।`
  );
});

bot.command('manage', async (ctx) => {
  const uid = String(ctx.from.id);
  const channels = await Channel.find({ ownerId: uid });
  if (channels.length === 0) {
    return ctx.reply('📭 अभी कोई चैनल नहीं जुड़ा है। नया चैनल जोड़ने के लिए /add दबाएं।');
  }

  const buttons = [];
  for (const ch of channels) {
    const failedCount = await FailedPost.countDocuments({ ownerId: uid, channelDbId: ch._id });
    const pendingCount = await ReservedTask.countDocuments({ ownerId: uid, channelDbId: ch._id, status: 'pending' });
    const label = `${ch.isPaused ? '⏸' : '▶️'} ${ch.sourceTitle} | ✅${ch.totalForwarded} ⏳${pendingCount} ⚠️${failedCount}`;
    buttons.push([Markup.button.callback(label, `mng_open_${ch._id}`)]);
  }

  await ctx.reply('⚙️ अपने जुड़े हुए चैनलों को मैनेज करें (✅=पूरी, ⏳=बाकी, ⚠️=फेल):', Markup.inlineKeyboard(buttons));
});

bot.action(/^mng_open_(.+)$/, async (ctx) => {
  const ch = await Channel.findById(ctx.match[1]);
  if (!ch) return ctx.answerCbQuery('चैनल नहीं मिला।');

  const groupingStatus = ch.useGrouping === false ? 'OFF (1-by-1)' : 'ON (Album)';
  const info =
    `🛠 चैनल सेटिंग्स: ${ch.sourceTitle}\n` +
    `• Short Code: #${ch.shortCode} | Sequence: ${ch.useSequence ? `ON (${ch.currentSequence})` : 'OFF'}\n` +
    `• Target ID: ${ch.targetId}\n` +
    `• Old / Future Filter: ${ch.oldFilter || 'all'} / ${ch.futureFilter || 'all'}\n` +
    `• Restricted Mode: ${ch.restrictedMode} | Size Limit: ${ch.maxSizeMB} MB\n` +
    `• Grouping (Album Mode): ${groupingStatus}\n` +
    `• कुल फ़ॉरवर्ड: ${ch.totalForwarded} पोस्ट`;

  await ctx.editMessageText(
    info,
    Markup.inlineKeyboard([
      [
        Markup.button.callback(ch.isPaused ? '▶️ Resume करें' : '⏸ Pause करें', `mng_toggle_${ch._id}`),
        Markup.button.callback(`📦 Grouping: ${ch.useGrouping === false ? 'OFF' : 'ON'}`, `mng_grp_${ch._id}`)
      ],
      [
        Markup.button.callback('📏 Limit: 300MB', `mng_lim_${ch._id}_300`),
        Markup.button.callback('📏 Limit: 1GB', `mng_lim_${ch._id}_1024`),
        Markup.button.callback('📏 Limit: 2GB', `mng_lim_${ch._id}_2048`)
      ],
      [
        Markup.button.callback('🔢 Seq Reset (0)', `mng_seqreset_${ch._id}`),
        Markup.button.callback('✏️ Custom MB लिखें', `mng_customlim_${ch._id}`)
      ],
      [
        Markup.button.callback('🗑 चैनल हटाएं', `mng_del_${ch._id}`)
      ]
    ])
  );
});

bot.action(/^mng_toggle_(.+)$/, async (ctx) => {
  const ch = await Channel.findById(ctx.match[1]);
  if (!ch) return;
  ch.isPaused = !ch.isPaused;
  await ch.save();
  await ctx.answerCbQuery(ch.isPaused ? 'चैनल पॉज़ कर दिया गया' : 'चैनल चालू कर दिया गया');
  return ctx.editMessageText(`✅ ${ch.sourceTitle} अब ${ch.isPaused ? '⏸ Paused' : '▶️ Active'} है। /manage से वापस देखें।`);
});

bot.action(/^mng_grp_(.+)$/, async (ctx) => {
  const ch = await Channel.findById(ctx.match[1]);
  if (!ch) return;
  ch.useGrouping = ch.useGrouping === false ? true : false;
  await ch.save();
  await ctx.answerCbQuery(
    ch.useGrouping ? '📦 Grouping ON (Album में जाएगी)' : '🔀 Grouping OFF (हमेशा 1-by-1 जाएगी)'
  );
  return ctx.editMessageText(
    `✅ ${ch.sourceTitle} के लिए Grouping अब **${ch.useGrouping ? 'ON (Album)' : 'OFF (1-by-1)'}** हो गई है। /manage से वापस देखें。`
  );
});

bot.action(/^mng_seqreset_(.+)$/, async (ctx) => {
  await Channel.findByIdAndUpdate(ctx.match[1], { currentSequence: 0 });
  await ctx.answerCbQuery('सीक्वेंस वापस 0 पर रीसेट हो गया!');
});

bot.action(/^mng_lim_(.+)_(\d+)$/, async (ctx) => {
  const chId = ctx.match[1];
  const mb = parseInt(ctx.match[2], 10);
  await Channel.findByIdAndUpdate(chId, { maxSizeMB: mb, restrictedMode: 'small_only' });
  await ctx.answerCbQuery(`Size Limit ${mb}MB सेट हो गई!`);
});

bot.action(/^mng_customlim_(.+)$/, async (ctx) => {
  const uid = String(ctx.from.id);
  wizardState.set(uid, { step: 'custom_size', channelId: ctx.match[1] });
  await ctx.reply('📏 अपनी मनपसंद अधिकतम Size Limit (MB में) लिखकर भेजें (जैसे 750 या 1500):');
});

bot.action(/^mng_del_(.+)$/, async (ctx) => {
  await Channel.findByIdAndDelete(ctx.match[1]);
  await ctx.editMessageText('🗑 चैनल को लिस्ट से हटा दिया गया है।');
});

bot.command('status', async (ctx) => {
  try {
    const uid = String(ctx.from.id);
    const st = getOwnerLiveStatus(uid);
    const pendingPass2 = await ReservedTask.countDocuments({ ownerId: uid, status: 'pending' });
    const failedCount = await FailedPost.countDocuments({ ownerId: uid });

    let msg =
      `📊 लाइव सिस्टम स्टेटस\n\n` +
      `• वर्तमान कार्य: ${st.activeTask}\n` +
      `• चैनल: ${st.channelTitle}\n` +
      `• विवरण: ${st.passInfo}\n` +
      `• Pass 2 कतार (Restricted): ${pendingPass2} फ़ाइलें बाकी\n` +
      `• Failed पोस्ट्स: ${failedCount} (/failed से देखें)\n`;

    if (st.cooldownSeconds > 0) {
      msg += `\n⏳ Telegram Cooldown: ${st.cooldownSeconds} सेकंड बाकी...`;
    }
    if (st.isDownloading) {
      if (st.groupTotal > 1) {
        const pendingInGroup = Math.max(0, st.groupTotal - st.groupDone);
        const modeText = st.isUngrouped ? '1-by-1 (Ungrouped)' : 'Grouped Album';
        msg += `\n📦 ग्रुप प्रोग्रेस (${modeText}):\n` +
               `  ├ कुल मीडिया: ${st.groupTotal}\n` +
               `  ├ डाउनलोड हो गईं: ${st.groupDone}\n` +
               `  ├ बाकी (Pending): ${pendingInGroup}\n` +
               `  └ अभी चल रही है: #${st.groupCurrent} (${st.progressPercent}%)`;
      } else {
        msg += `\n📥 डाउनलोड प्रोग्रेस: ${st.progressPercent}% पूरा`;
      }
    }

    const actionRows = [];
    if (st.isDownloading) {
      actionRows.push([Markup.button.callback('⏭ इस फ़ाइल को Skip करें', 'skip_current_dl')]);
      if (st.groupTotal > 1 && !st.isUngrouped) {
        actionRows.push([Markup.button.callback('🔀 Group हटाएं (1-by-1 करें)', 'ungroup_current_dl')]);
      }
    }
    if (st.directLink) {
      actionRows.push([Markup.button.url('🔗 वर्तमान पोस्ट खोलें', st.directLink)]);
    }
    const buttons = actionRows.length > 0 ? Markup.inlineKeyboard(actionRows) : undefined;

    await ctx.reply(msg, buttons);
  } catch (err) {
    await ctx.reply(`⚠️ Status Error: ${err.message}`);
  }
});

bot.action('skip_current_dl', async (ctx) => {
  const uid = String(ctx.from.id);
  const ok = requestSkipCurrentFile(uid);
  await ctx.answerCbQuery(ok ? '⏭ वर्तमान फ़ाइल को Skip करने का आदेश दे दिया गया है!' : 'अभी कोई फ़ाइल डाउनलोड नहीं हो रही।');
});

bot.action('ungroup_current_dl', async (ctx) => {
  const uid = String(ctx.from.id);
  const ok = requestUngroupCurrent(uid);
  await ctx.answerCbQuery(
    ok
      ? '🔀 इस पोस्ट की Grouping हटा दी गई है! अब यह 1-by-1 डाउनलोड और अपलोड होगी।'
      : 'अभी कोई Group डाउनलोड नहीं हो रहा।'
  );
});

bot.command('failed', async (ctx) => {
  const uid = String(ctx.from.id);
  const failedList = await FailedPost.find({ ownerId: uid }).limit(5);
  if (failedList.length === 0) {
    return ctx.reply('✅ कोई भी Failed पोस्ट नहीं है!');
  }

  for (const item of failedList) {
    const text =
      `⚠️ Failed Post\n` +
      `• चैनल: ${item.sourceTitle}\n` +
      `• Reserved Tag: ${item.reservedSeqNumber ? `#${item.shortCode}-${item.reservedSeqNumber}` : 'N/A'}\n` +
      `• कारण: ${item.reason}`;

    await ctx.reply(
      text,
      Markup.inlineKeyboard(
        [
          [
            Markup.button.callback('🔄 Retry Now', `fail_retry_${item._id}`),
            Markup.button.callback('🗑 Skip/हटाएं', `fail_del_${item._id}`)
          ],
          item.directLink ? [Markup.button.url('🔗 Open Post', item.directLink)] : []
        ].filter((r) => r.length > 0)
      )
    );
  }
});

bot.action(/^fail_del_(.+)$/, async (ctx) => {
  await FailedPost.findByIdAndDelete(ctx.match[1]);
  await ctx.editMessageText('🗑 इस Failed पोस्ट को सूची से हटा दिया गया。');
});

bot.action(/^fail_retry_(.+)$/, async (ctx) => {
  const uid = String(ctx.from.id);
  const item = await FailedPost.findById(ctx.match[1]);
  const client = userClients.get(uid);
  if (!item || !client) return ctx.answerCbQuery('डेटा या क्लाइंट उपलब्ध नहीं है。');

  await ctx.editMessageText('⏳ पुनः डाउनलोड और अपलोड करने की कोशिश जारी है...');
  try {
    const settings = await Setting.findOne({ ownerId: uid });
    const chDoc = await Channel.findById(item.channelDbId);
    const msgs = await client.getMessages(item.sourceId, { ids: item.sourceMsgIds });
    const validMsgs = (msgs || []).filter(Boolean);

    const finalCaption = buildFinalCaption({
      useSequence: item.useSequence,
      shortCode: item.shortCode,
      seqNumber: item.reservedSeqNumber,
      isRestrictedDownload: true,
      rawCaption: item.originalCaption,
      settings
    });

    const sentIds = await downloadAndUploadRestricted(client, chDoc, validMsgs, finalCaption, uid);
    if (chDoc) {
      await saveToVaultAndCatalog({
        client,
        ownerId: uid,
        settings,
        channelDoc: chDoc,
        sentMsgIds: sentIds,
        firstMediaInfo: null,
        rawCaption: item.originalCaption,
        seqNumber: item.reservedSeqNumber,
        isRestrictedDownload: true
      });
    }
    await FailedPost.findByIdAndDelete(item._id);
    await ctx.editMessageText('✅ Retry सफल रहा! फ़ाइल अपलोड कर दी गई है।');
  } catch (err) {
    await ctx.editMessageText(`❌ Retry फिर विफल रहा: ${err.message}`);
  }
});

bot.command('export_backup', async (ctx) => {
  const uid = String(ctx.from.id);
  if (uid !== OWNER_ID) return ctx.reply('⛔ केवल Owner के लिए।');

  const args = ctx.message.text.trim().split(/\s+/);
  const targetUserId = args[1] || uid; // Agar ID di hai to uski, warna Owner ki

  try {
    const channels = await Channel.find({ ownerId: targetUserId }).lean();
    const catalog = await Catalog.find({ ownerId: targetUserId }).lean();
    const settings = await Setting.findOne({ ownerId: targetUserId }).lean();

    if (channels.length === 0 && catalog.length === 0 && !settings) {
      return ctx.reply(`⚠️ यूज़र ${targetUserId} का कोई डेटा डेटाबेस में नहीं मिला।`);
    }

    const backupData = {
      exportedAt: new Date(),
      userId: targetUserId,
      settings,
      channels,
      catalog
    };

    const filePath = path.join(__dirname, `backup_${targetUserId}_${Date.now()}.json`);
    await fs.writeJson(filePath, backupData, { spaces: 2 });
    await ctx.replyWithDocument({
      source: filePath,
      filename: `backup_${targetUserId}.json`
    });
    await fs.remove(filePath);
  } catch (err) {
    return ctx.reply(`❌ Backup Error: ${err.message}`);
  }
});

bot.command('reindex', async (ctx) => {
  const uid = String(ctx.from.id);
  if (uid !== OWNER_ID) return ctx.reply('⛔ केवल Owner के लिए।');
  const client = userClients.get(uid);
  const channels = await Channel.find({ ownerId: uid });
  if (!client || channels.length === 0) return ctx.reply('⚠️ कोई कनेक्टेड क्लाइंट या चैनल नहीं मिला।');

  await ctx.reply('🔄 Target चैनलों को स्कैन करके Mini-App Catalog दोबारा बनाया जा रहा है...');
  const uniqueTargets = [...new Set(channels.map((c) => c.targetId))];
  let count = 0;

  for (const targetId of uniqueTargets) {
    const msgs = await client.getMessages(targetId, { limit: 500 });
    for (const m of msgs) {
      if (!m || !m.message) continue;
      const tagMatch = m.message.match(/^#([A-Z0-9]+)-(\d+)/);
      if (tagMatch) {
        const cat = tagMatch[1];
        const lines = m.message.split('\n').filter(Boolean);
        const title = (lines[1] || 'Media').slice(0, 75);
        await Catalog.findOneAndUpdate(
          { ownerId: uid, msgIds: [m.id] },
          { ownerId: uid, msgIds: [m.id], cat, title, meta: 'V|0|0MB' },
          { upsert: true }
        );
        count++;
      }
    }
  }
  await ctx.reply(`✅ Re-index पूरा हुआ! कुल ${count} पोस्ट्स डेटाबेस में रीस्टोर हो गई हैं।`);
});

bot.command('stopall', async (ctx) => {
  const uid = String(ctx.from.id);
  await Setting.updateOne({ ownerId: uid }, { isGlobalPaused: true }, { upsert: true });
  await ctx.reply('🛑 पूरा सिस्टम अस्थायी रूप से रोक (Pause) दिया गया है।');
});

bot.command('startall', async (ctx) => {
  const uid = String(ctx.from.id);
  await Setting.updateOne({ ownerId: uid }, { isGlobalPaused: false }, { upsert: true });
  await ctx.reply('▶️ सिस्टम दोबारा चालू कर दिया गया है!');
});

bot.catch((err, ctx) => {
  console.error('⚠️ Bot Error:', err.message);
});

async function bootstrap() {
  await connectDB(MONGO_URI);

  const savedUsers = await User.find({ sessionString: { $ne: '' } });
  for (const u of savedUsers) {
    if (u.ownerId === OWNER_ID || (PUBLIC_MODE && u.isApproved)) {
      await startUserClient(u.ownerId, u.sessionString);
    }
  }

  if (!userClients.has(OWNER_ID) && process.env.SESSION_STRING) {
    await startUserClient(OWNER_ID, process.env.SESSION_STRING);
  }

  await bot.launch();
  console.log('🤖 Controller Bot टेलीग्राम पर लाइव हो गया है!');
}

bootstrap();
