const fs = require('fs-extra');
const path = require('path');
const {
  Setting,
  Channel,
  ReservedTask,
  FailedPost,
  Dedup,
  Catalog
} = require('./database');
const {
  groupMatchesFilter,
  extractFileKey,
  getMediaInfo,
  buildFinalCaption,
  safeTelegramCall
} = require('./utils');

const TEMP_DIR = path.join(__dirname, 'temp_downloads');
fs.ensureDirSync(TEMP_DIR);

// हर Owner का लाइव स्टेटस व Skip फ्लैग
const ownerLiveStatus = new Map();
const skipFlags = new Map();
const activeWorkers = new Set();

function getOwnerLiveStatus(ownerId) {
  if (!ownerLiveStatus.has(ownerId)) {
    ownerLiveStatus.set(ownerId, {
      activeTask: 'Idle (कोई काम नहीं चल रहा)',
      channelTitle: '-',
      passInfo: '-',
      isDownloading: false,
      progressPercent: 0,
      cooldownSeconds: 0,
      directLink: ''
    });
  }
  return ownerLiveStatus.get(ownerId);
}

function updateStatus(ownerId, patch) {
  const current = getOwnerLiveStatus(ownerId);
  ownerLiveStatus.set(ownerId, { ...current, ...patch });
}

function requestSkipCurrentFile(ownerId) {
  const st = getOwnerLiveStatus(ownerId);
  if (!st.isDownloading) return false;
  skipFlags.set(ownerId, true);
  return true;
}

// हार्ड टाइमआउट हेल्पर (ताकि कोई फ़ाइल 100% पर हमेशा के लिए न अटके)
function withTimeout(promise, ms, errorMsg) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(errorMsg)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

// डायरेक्ट Telegram लिंक बनाना
function buildDirectPostLink(sourceId, sourceUsername, msgId) {
  if (sourceUsername) {
    return `https://t.me/${sourceUsername}/${msgId}`;
  }
  const cleanId = String(sourceId).replace(/^-100/, '');
  return `https://t.me/c/${cleanId}/${msgId}`;
}

// 1. Target में जाने के बाद 3-Layer Backup Vault + Mini-App Catalog सेव करना
async function saveToVaultAndCatalog({
  client,
  ownerId,
  settings,
  channelDoc,
  sentMsgIds,
  firstMediaInfo,
  rawCaption,
  seqNumber,
  isRestrictedDownload
}) {
  if (!sentMsgIds || sentMsgIds.length === 0) return;

  if (settings?.backupVaultId) {
    try {
      await safeTelegramCall(() =>
        client.forwardMessages(settings.backupVaultId, {
          messages: sentMsgIds,
          fromPeer: channelDoc.targetId,
          dropAuthor: true
        })
      );
    } catch (err) {
      console.error('Backup Vault Forward Error:', err.message);
    }
  }

  const cleanLine = (rawCaption || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);

  const prefix =
    channelDoc.useSequence && seqNumber ? `#${channelDoc.shortCode}-${seqNumber} ` : '';
  const title = `${prefix}${cleanLine || channelDoc.headerName || 'Media'}`.slice(0, 80);

  await Catalog.create({
    ownerId,
    msgIds: sentMsgIds,
    cat: channelDoc.shortCode,
    title,
    meta: firstMediaInfo?.meta || (isRestrictedDownload ? 'V|0|0MB' : 'F|0|0MB')
  });
}

// 2. Stream-to-Disk Restricted Download (One-by-One) & Grouped Upload with Timeout + Skip
async function downloadAndUploadRestricted(client, channelDoc, messages, finalCaption, ownerId) {
  skipFlags.set(ownerId, false);
  const downloadedFiles = [];

  try {
    const firstMsgId = messages.find((m) => m?.id)?.id;
    const directLink = firstMsgId
      ? buildDirectPostLink(channelDoc.sourceId, channelDoc.sourceUsername, firstMsgId)
      : '';

    updateStatus(ownerId, {
      isDownloading: true,
      progressPercent: 0,
      directLink
    });

    // एक-एक करके (One-by-One) डाउनलोड
    for (let i = 0; i < messages.length; i++) {
      if (skipFlags.get(ownerId)) {
        throw new Error('USER_SKIPPED_FILE');
      }

      const m = messages[i];
      if (!m || !m.media) continue;

      const ext = m.photo ? '.jpg' : '.mp4';
      const filePath = path.join(TEMP_DIR, `${ownerId}_${Date.now()}_${i}${ext}`);

      await withTimeout(
        client.downloadMedia(m, {
          outputFile: filePath,
          progressCallback: (downloaded, total) => {
            if (skipFlags.get(ownerId)) {
              throw new Error('USER_SKIPPED_FILE');
            }
            if (total && Number(total) > 0) {
              const pct = Math.min(99, Math.round((Number(downloaded) / Number(total)) * 100));
              updateStatus(ownerId, { progressPercent: pct });
            }
          }
        }),
        4 * 60 * 1000, // 4 मिनट डाउनलोड टाइमआउट
        'DOWNLOAD_TIMEOUT'
      );

      downloadedFiles.push(filePath);
    }

    if (downloadedFiles.length === 0) {
      throw new Error('कोई डाउनलोड करने योग्य मीडिया नहीं मिला');
    }

    if (skipFlags.get(ownerId)) {
      throw new Error('USER_SKIPPED_FILE');
    }

    // 100% डाउनलोड पूरा, अब अपलोड शुरू
    updateStatus(ownerId, { progressPercent: 100 });

    const sent = await withTimeout(
      safeTelegramCall(
        () =>
          client.sendFile(channelDoc.targetId, {
            file: downloadedFiles.length === 1 ? downloadedFiles[0] : downloadedFiles,
            caption: finalCaption,
            supportsStreaming: true
          }),
        (sec) => updateStatus(ownerId, { cooldownSeconds: sec })
      ),
      3 * 60 * 1000, // 3 मिनट अपलोड टाइमआउट (100% पर अटकने से रोकने के लिए)
      'UPLOAD_TIMEOUT_AT_100'
    );

    updateStatus(ownerId, { cooldownSeconds: 0 });

    const sentArr = Array.isArray(sent) ? sent : [sent];
    return sentArr.map((x) => x.id).filter(Boolean);
  } finally {
    updateStatus(ownerId, { isDownloading: false, progressPercent: 0, directLink: '' });
    skipFlags.set(ownerId, false);
    for (const fp of downloadedFiles) {
      await fs.remove(fp).catch(() => {});
    }
  }
}

// 3. एक पोस्ट या एल्बम ग्रुप को प्रोसेस करना (Pass 1 & Live दोनों के लिए)
async function processMessageGroup({
  client,
  ownerId,
  channelDoc,
  messages,
  filterRule,
  isOldPass1,
  needHeader
}) {
  if (!messages || messages.length === 0) return false;
  if (!groupMatchesFilter(messages, filterRule)) return false;

  const settings = await Setting.findOne({ ownerId });
  if (settings?.isGlobalPaused || channelDoc.isPaused) return false;

  const firstMediaMsg = messages.find((m) => m.media) || messages[0];
  const fileKey = extractFileKey(firstMediaMsg);
  if (fileKey) {
    const exists = await Dedup.findOne({
      ownerId,
      targetId: channelDoc.targetId,
      fileKey
    });
    if (exists) return false;
  }

  const rawCaption = messages.map((m) => m.message || '').find((t) => t.trim().length > 0) || '';
  const mediaInfo = getMediaInfo(firstMediaMsg);
  const totalSizeMB = messages.reduce((sum, m) => sum + getMediaInfo(m).sizeMB, 0);

  if (needHeader && channelDoc.headerName) {
    const headerMsg = await safeTelegramCall(
      () =>
        client.sendMessage(channelDoc.targetId, {
          message: `📌 **${channelDoc.headerName}**`,
          replyTo: channelDoc.lastTargetMsgId || undefined
        }),
      (sec) => updateStatus(ownerId, { cooldownSeconds: sec })
    );
    updateStatus(ownerId, { cooldownSeconds: 0 });
    if (headerMsg?.id) {
      channelDoc.lastTargetMsgId = headerMsg.id;
      await channelDoc.save();
    }
  }

  let seqNumber = null;
  if (channelDoc.useSequence) {
    channelDoc.currentSequence += 1;
    seqNumber = channelDoc.currentSequence;
    await channelDoc.save();
  }

  const isRestricted = Boolean(firstMediaMsg.noforwards || firstMediaMsg.chat?.noforwards);

  // --- केस A: Restricted Content (Forwarding Off) ---
  if (isRestricted) {
    if (channelDoc.restrictedMode === 'auto_skip') {
      if (channelDoc.useSequence && seqNumber) {
        channelDoc.currentSequence -= 1;
        await channelDoc.save();
      }
      return false;
    }

    if (channelDoc.restrictedMode === 'small_only' && totalSizeMB > channelDoc.maxSizeMB) {
      await FailedPost.create({
        ownerId,
        channelDbId: channelDoc._id,
        sourceId: channelDoc.sourceId,
        sourceTitle: channelDoc.sourceTitle,
        sourceMsgIds: messages.map((m) => m.id),
        directLink: buildDirectPostLink(
          channelDoc.sourceId,
          channelDoc.sourceUsername,
          firstMediaMsg.id
        ),
        targetId: channelDoc.targetId,
        reservedSeqNumber: seqNumber,
        shortCode: channelDoc.shortCode,
        useSequence: channelDoc.useSequence,
        originalCaption: rawCaption,
        reason: `फ़ाइल साइज़ (${Math.round(totalSizeMB)}MB) सेट लिमिट (${channelDoc.maxSizeMB}MB) से ज़्यादा है`
      });
      return false;
    }

    if (isOldPass1) {
      await ReservedTask.create({
        ownerId,
        channelDbId: channelDoc._id,
        sourceId: channelDoc.sourceId,
        sourceMsgIds: messages.map((m) => m.id),
        targetId: channelDoc.targetId,
        reservedSeqNumber: seqNumber || 0,
        shortCode: channelDoc.shortCode,
        useSequence: channelDoc.useSequence,
        originalCaption: rawCaption,
        fileSizeMB: totalSizeMB
      });
      return false;
    }

    try {
      const finalCaption = buildFinalCaption({
        useSequence: channelDoc.useSequence,
        shortCode: channelDoc.shortCode,
        seqNumber,
        isRestrictedDownload: true,
        rawCaption,
        settings
      });

      const sentIds = await downloadAndUploadRestricted(
        client,
        channelDoc,
        messages,
        finalCaption,
        ownerId
      );

      if (sentIds.length > 0) {
        channelDoc.lastTargetMsgId = sentIds[sentIds.length - 1];
        channelDoc.totalForwarded += 1;
        await channelDoc.save();

        if (fileKey) {
          await Dedup.create({ ownerId, targetId: channelDoc.targetId, fileKey }).catch(() => {});
        }
        await saveToVaultAndCatalog({
          client,
          ownerId,
          settings,
          channelDoc,
          sentMsgIds: sentIds,
          firstMediaInfo: mediaInfo,
          rawCaption,
          seqNumber,
          isRestrictedDownload: true
        });
        return true;
      }
    } catch (err) {
      await FailedPost.create({
        ownerId,
        channelDbId: channelDoc._id,
        sourceId: channelDoc.sourceId,
        sourceTitle: channelDoc.sourceTitle,
        sourceMsgIds: messages.map((m) => m.id),
        directLink: buildDirectPostLink(
          channelDoc.sourceId,
          channelDoc.sourceUsername,
          firstMediaMsg.id
        ),
        targetId: channelDoc.targetId,
        reservedSeqNumber: seqNumber,
        shortCode: channelDoc.shortCode,
        useSequence: channelDoc.useSequence,
        originalCaption: rawCaption,
        reason: err.message
      });
    }
    return false;
  }

  // --- केस B: Normal Fast Forward (Forwarding ON) ---
  try {
    const finalCaption = buildFinalCaption({
      useSequence: channelDoc.useSequence,
      shortCode: channelDoc.shortCode,
      seqNumber,
      isRestrictedDownload: false,
      rawCaption,
      settings
    });

    const mediaList = messages.filter((m) => m.media).map((m) => m.media);
    const sent = await safeTelegramCall(
      () =>
        client.sendFile(channelDoc.targetId, {
          file: mediaList.length === 1 ? mediaList[0] : mediaList,
          caption: finalCaption
        }),
      (sec) => updateStatus(ownerId, { cooldownSeconds: sec })
    );
    updateStatus(ownerId, { cooldownSeconds: 0 });

    const sentArr = Array.isArray(sent) ? sent : [sent];
    const sentIds = sentArr.map((x) => x.id).filter(Boolean);

    if (sentIds.length > 0) {
      channelDoc.lastTargetMsgId = sentIds[sentIds.length - 1];
      channelDoc.totalForwarded += 1;
      await channelDoc.save();

      if (fileKey) {
        await Dedup.create({ ownerId, targetId: channelDoc.targetId, fileKey }).catch(() => {});
      }
      await saveToVaultAndCatalog({
        client,
        ownerId,
        settings,
        channelDoc,
        sentMsgIds: sentIds,
        firstMediaInfo: mediaInfo,
        rawCaption,
        seqNumber,
        isRestrictedDownload: false
      });
      return true;
    }
  } catch (err) {
    if (isOldPass1 && channelDoc.restrictedMode !== 'auto_skip') {
      await ReservedTask.create({
        ownerId,
        channelDbId: channelDoc._id,
        sourceId: channelDoc.sourceId,
        sourceMsgIds: messages.map((m) => m.id),
        targetId: channelDoc.targetId,
        reservedSeqNumber: seqNumber || 0,
        shortCode: channelDoc.shortCode,
        useSequence: channelDoc.useSequence,
        originalCaption: rawCaption,
        fileSizeMB: totalSizeMB
      });
    } else {
      await FailedPost.create({
        ownerId,
        channelDbId: channelDoc._id,
        sourceId: channelDoc.sourceId,
        sourceTitle: channelDoc.sourceTitle,
        sourceMsgIds: messages.map((m) => m.id),
        directLink: buildDirectPostLink(
          channelDoc.sourceId,
          channelDoc.sourceUsername,
          firstMediaMsg.id
        ),
        targetId: channelDoc.targetId,
        reservedSeqNumber: seqNumber,
        shortCode: channelDoc.shortCode,
        useSequence: channelDoc.useSequence,
        originalCaption: rawCaption,
        reason: err.message
      });
    }
  }
  return false;
}

// 4. मैसेज लिस्ट को एल्बम (groupedId) के हिसाब से एक साथ जोड़ना
function groupMessagesByAlbum(rawMessages) {
  const ordered = [...rawMessages].sort((a, b) => a.id - b.id);
  const groups = [];
  const albumMap = new Map();

  for (const m of ordered) {
    if (!m || !m.media) continue;
    if (m.groupedId) {
      const gKey = m.groupedId.toString();
      if (!albumMap.has(gKey)) {
        const arr = [];
        albumMap.set(gKey, arr);
        groups.push(arr);
      }
      albumMap.get(gKey).push(m);
    } else {
      groups.push([m]);
    }
  }
  return groups;
}

// 5. बैकग्राउंड Two-Pass Queue Worker
async function runOwnerBackgroundWorker(ownerId, getClientFn) {
  if (activeWorkers.has(ownerId)) return;
  activeWorkers.add(ownerId);

  let sentCounterSinceBreak = 0;

  (async () => {
    while (true) {
      try {
        const client = getClientFn(ownerId);
        const settings = await Setting.findOne({ ownerId });

        if (!client || settings?.isGlobalPaused) {
          updateStatus(ownerId, {
            activeTask: settings?.isGlobalPaused ? '⏸ Paused (/startall दबाएं)' : 'Idle',
            channelTitle: '-',
            passInfo: '-',
            directLink: ''
          });
          await new Promise((r) => setTimeout(r, 4000));
          continue;
        }

        const pendingPass1Channel = await Channel.findOne({
          ownerId,
          isPaused: false,
          oldPass1Done: false,
          oldFilter: { $nin: ['off', 'skip'] }
        }).sort({ createdAt: 1 });

        if (pendingPass1Channel) {
          updateStatus(ownerId, {
            activeTask: '🚀 Pass 1: Fast Transfer (Old Posts)',
            channelTitle: pendingPass1Channel.sourceTitle,
            passInfo: `Tag: #${pendingPass1Channel.shortCode}`,
            directLink: ''
          });

          let needHeader = pendingPass1Channel.lastProcessedOldMsgId === 0;

          while (true) {
            const freshCh = await Channel.findById(pendingPass1Channel._id);
            const freshSet = await Setting.findOne({ ownerId });
            if (!freshCh || freshCh.isPaused || freshSet?.isGlobalPaused) break;

            const batch = await safeTelegramCall(
              () =>
                client.getMessages(freshCh.sourceId, {
                  limit: 40,
                  minId: freshCh.lastProcessedOldMsgId,
                  reverse: true
                }),
              (sec) => updateStatus(ownerId, { cooldownSeconds: sec })
            );
            updateStatus(ownerId, { cooldownSeconds: 0 });

            if (!batch || batch.length === 0) {
              freshCh.oldPass1Done = true;
              await freshCh.save();
              break;
            }

            const groups = groupMessagesByAlbum(batch);
            for (const grp of groups) {
              const didSend = await processMessageGroup({
                client,
                ownerId,
                channelDoc: freshCh,
                messages: grp,
                filterRule: freshCh.oldFilter,
                isOldPass1: true,
                needHeader
              });
              needHeader = false;

              if (didSend) {
                sentCounterSinceBreak += 1;
                if (sentCounterSinceBreak >= 25) {
                  sentCounterSinceBreak = 0;
                  await new Promise((r) => setTimeout(r, 15000));
                } else {
                  await new Promise((r) => setTimeout(r, 3800));
                }
              } else {
                await new Promise((r) => setTimeout(r, 500));
              }
            }

            const maxId = Math.max(...batch.map((m) => m.id));
            freshCh.lastProcessedOldMsgId = maxId;
            await freshCh.save();
          }
          continue;
        }

        const nextTask = await ReservedTask.findOne({
          ownerId,
          status: 'pending'
        }).sort({ createdAt: 1, reservedSeqNumber: 1 });

        if (nextTask) {
          const chDoc = await Channel.findById(nextTask.channelDbId);
          if (!chDoc || chDoc.isPaused) {
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }

          const taskDirectLink = buildDirectPostLink(
            nextTask.sourceId,
            chDoc.sourceUsername,
            nextTask.sourceMsgIds[0]
          );

          updateStatus(ownerId, {
            activeTask: '📥 Pass 2: Restricted Download',
            channelTitle: chDoc.sourceTitle,
            passInfo: `Reserved #${nextTask.shortCode}-${nextTask.reservedSeqNumber}`,
            directLink: taskDirectLink
          });

          try {
            const msgs = await client.getMessages(nextTask.sourceId, {
              ids: nextTask.sourceMsgIds
            });
            const validMsgs = (msgs || []).filter(Boolean);

            const finalCaption = buildFinalCaption({
              useSequence: nextTask.useSequence,
              shortCode: nextTask.shortCode,
              seqNumber: nextTask.reservedSeqNumber,
              isRestrictedDownload: true,
              rawCaption: nextTask.originalCaption,
              settings
            });

            const sentIds = await downloadAndUploadRestricted(
              client,
              chDoc,
              validMsgs,
              finalCaption,
              ownerId
            );

            if (sentIds.length > 0) {
              chDoc.lastTargetMsgId = sentIds[sentIds.length - 1];
              chDoc.totalForwarded += 1;
              await chDoc.save();

              const firstMediaMsg = validMsgs.find((m) => m.media) || validMsgs[0];
              const fileKey = extractFileKey(firstMediaMsg);
              if (fileKey) {
                await Dedup.create({ ownerId, targetId: chDoc.targetId, fileKey }).catch(() => {});
              }

              await saveToVaultAndCatalog({
                client,
                ownerId,
                settings,
                channelDoc: chDoc,
                sentMsgIds: sentIds,
                firstMediaInfo: getMediaInfo(firstMediaMsg),
                rawCaption: nextTask.originalCaption,
                seqNumber: nextTask.reservedSeqNumber,
                isRestrictedDownload: true
              });
            }

            await ReservedTask.findByIdAndDelete(nextTask._id);
            await new Promise((r) => setTimeout(r, 3000));
          } catch (err) {
            await FailedPost.create({
              ownerId,
              channelDbId: chDoc._id,
              sourceId: nextTask.sourceId,
              sourceTitle: chDoc.sourceTitle,
              sourceMsgIds: nextTask.sourceMsgIds,
              directLink: taskDirectLink,
              targetId: nextTask.targetId,
              reservedSeqNumber: nextTask.reservedSeqNumber,
              shortCode: nextTask.shortCode,
              useSequence: nextTask.useSequence,
              originalCaption: nextTask.originalCaption,
              reason: err.message
            });
            await ReservedTask.findByIdAndDelete(nextTask._id);
          }
          continue;
        }

        updateStatus(ownerId, {
          activeTask: '🟢 Live Monitoring (नई पोस्ट का इंतज़ार)',
          channelTitle: 'सभी सक्रिय चैनल',
          passInfo: 'सब अप-टू-डेट है',
          directLink: ''
        });
        await new Promise((r) => setTimeout(r, 4000));
      } catch (loopErr) {
        console.error('Worker Loop Error:', loopErr.message);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  })();
}

module.exports = {
  getOwnerLiveStatus,
  requestSkipCurrentFile,
  processMessageGroup,
  runOwnerBackgroundWorker,
  downloadAndUploadRestricted,
  saveToVaultAndCatalog
};
