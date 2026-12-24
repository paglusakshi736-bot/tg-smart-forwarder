const crypto = require('crypto');

function matchMediaFilter(msg, filterRule) {
  if (!filterRule || filterRule === 'off' || filterRule === 'skip') return false;
  if (!msg) return false;

  const isTextOnly = Boolean(!msg.media && msg.message && msg.message.trim().length > 0);
  if (filterRule === 'text') return isTextOnly;

  if (!msg.media) return filterRule === 'all' && isTextOnly;

  const isPhoto = Boolean(msg.photo);
  const doc = msg.document;
  const mime = doc?.mimeType || '';
  const isVideo = Boolean(
    msg.video ||
      mime.startsWith('video/') ||
      (doc?.attributes || []).some((a) => a.className === 'DocumentAttributeVideo')
  );
  const isFile = Boolean(doc && !isVideo);

  if (filterRule === 'video') return isVideo;
  if (filterRule === 'photo') return isPhoto;
  if (filterRule === 'file') return isFile;
  if (filterRule === 'video_photo') return isVideo || isPhoto;
  if (filterRule === 'all') return isVideo || isPhoto || isFile;
  return false;
}

function groupMatchesFilter(messages, filterRule) {
  return (messages || []).some((m) => matchMediaFilter(m, filterRule));
}

function extractFileKey(msg) {
  if (!msg || !msg.media) return null;
  if (msg.document) {
    const size = msg.document.size ? msg.document.size.toString() : '0';
    const docId = msg.document.id ? msg.document.id.toString() : '';
    return `doc_${docId}_${size}`;
  }
  if (msg.photo) {
    const photoId = msg.photo.id ? msg.photo.id.toString() : '';
    return `photo_${photoId}`;
  }
  const textHash = crypto
    .createHash('md5')
    .update(msg.message || String(msg.id))
    .digest('hex');
  return `msg_${textHash}`;
}

function getMediaInfo(msg) {
  if (!msg) return { type: 'T', sizeMB: 0, meta: 'T|0|0MB' };

  if (msg.photo) {
    return { type: 'P', sizeMB: 0.5, meta: 'P|0|1MB' };
  }

  if (msg.document) {
    const bytes = Number(msg.document.size || 0);
    const sizeMB = Math.round((bytes / (1024 * 1024)) * 10) / 10;
    const videoAttr = (msg.document.attributes || []).find(
      (a) => a.className === 'DocumentAttributeVideo'
    );
    const isVideo = Boolean(videoAttr || (msg.document.mimeType || '').startsWith('video/'));
    const type = isVideo ? 'V' : 'F';
    const dur = videoAttr?.duration ? Math.round(videoAttr.duration) : 0;
    return {
      type,
      sizeMB,
      meta: `${type}|${dur}|${Math.round(sizeMB)}MB`
    };
  }

  return { type: 'F', sizeMB: 0, meta: 'F|0|0MB' };
}

function cleanCaptionText(rawText, blacklistWords = [], replaceRules = []) {
  if (!rawText) return '';
  let text = String(rawText);

    if (Array.isArray(replaceRules) && replaceRules.length > 0) {
    for (const rule of replaceRules) {
      if (!rule || !rule.target) continue;
      const replacement = rule.replacement !== undefined ? String(rule.replacement) : '';
      const rawTarget = String(rule.target);

      // Agar target mein .* ho toh uske aage ki poori line match kare
      if (rawTarget.includes('.*')) {
        const prefix = rawTarget.split('.*')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(new RegExp(prefix + '.*', 'gi'), replacement);
      } else {
        const escapedTarget = rawTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(new RegExp(escapedTarget, 'gi'), replacement);
      }
    }
  }


  text = text.replace(/@[a-zA-Z0-9_]{3,}/g, '');
  text = text.replace(/@\S+/g, '');
  text = text.replace(/#\S+/g, '');
  text = text.replace(/(https?:\/\/|t\.me\/)\S+/gi, '');

  for (const word of blacklistWords) {
    if (!word) continue;
    const escaped = String(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escaped, 'gi'), '');
  }

  text = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''))
    .join('\n')
    .trim();

  return text;
}

function buildFinalCaption({
  useSequence,
  shortCode,
  seqNumber,
  isRestrictedDownload,
  rawCaption,
  settings
}) {
  const parts = [];

  if (useSequence && shortCode && seqNumber) {
    const resTag = isRestrictedDownload ? ' (Restricted Download)' : '';
    parts.push(`#${shortCode}-${seqNumber}${resTag}`);
  } else if (isRestrictedDownload && shortCode) {
    parts.push(`#${shortCode} (Restricted Download)`);
  }

  const cleaned = cleanCaptionText(
    rawCaption,
    settings?.blacklistWords || [],
    settings?.replaceRules || []
  );
  if (cleaned) {
    parts.push(cleaned);
  }

  const footerLines = [];
  if (settings?.mainChannelLink) {
    footerLines.push(`📢 Main Channel: ${settings.mainChannelLink}`);
  }
  if (settings?.backupChannelLink) {
    footerLines.push(`🔄 Backup Channel: ${settings.backupChannelLink}`);
  }
  if (settings?.footerNote) {
    footerLines.push(settings.footerNote);
  }

  if (footerLines.length > 0) {
    parts.push(footerLines.join('\n'));
  }

  return parts.join('\n\n').slice(0, 1020);
}

async function safeTelegramCall(fn, onCooldownUpdate) {
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const waitSec =
        err?.seconds ||
        (err?.errorMessage && err.errorMessage.startsWith('FLOOD_WAIT_')
          ? parseInt(err.errorMessage.replace('FLOOD_WAIT_', ''), 10)
          : 0);

      if (waitSec > 0) {
        const totalWait = waitSec + 2;
        if (onCooldownUpdate) onCooldownUpdate(totalWait);
        await new Promise((r) => setTimeout(r, totalWait * 1000));
        if (onCooldownUpdate) onCooldownUpdate(0);
      } else {
        throw err;
      }
    }
  }
}

module.exports = {
  matchMediaFilter,
  groupMatchesFilter,
  extractFileKey,
  getMediaInfo,
  cleanCaptionText,
  buildFinalCaption,
  safeTelegramCall
};
