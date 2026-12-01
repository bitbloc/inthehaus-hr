import { NextResponse, after } from 'next/server';
import { Client } from '@/utils/lineClient';
import { BRAND } from '@/utils/brand';
import { getSchemaWeather, formatWeatherMessage, formatWeatherFlex } from '../../../utils/weather';
import { classifyAndAnalyzeImage, transcribeAudio } from '../../../utils/gemini';
import { claudeEnabled } from '../../../utils/claude-genai';
import { LATE_GRACE_MINUTES, minutesAfter } from '../../../utils/attendance';
import { getIngredientPrices } from '../../../utils/price';
import { saveMessage, cleanupOldHistory, getEmployeeByLineId, getYuzuConfigs, checkIsBoss } from '../../../utils/memory';
import { handleRosterCommand, handleRosterPostback } from './handlers/rosterHandler';
import { handleStockPostback } from './handlers/stockHandler';
import { handleSlipImage, handleFakeSlipAlert } from './handlers/slipHandler';
import { handleBusinessCardImage } from './handlers/ocrHandler';
import { verifySlipWithEasySlip, reconcileSlipVerification } from '../../../utils/easyslip';
import { handleChatCommand, handleChatPostback } from './handlers/chatHandler';
import { isEspressoShotReport, handleEspressoShotAnalysis } from './handlers/espressoHandler';
import sharp from 'sharp';
import { looksLikePaymentSlip } from '../../../utils/slipGate';

export const maxDuration = 60;

const client = new Client({
  channelAccessToken: process.env.CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.CHANNEL_SECRET,
});

// Cache to prevent duplicate vision replies within the same container instance
const lastVisionReplyTime = new Map();

// De-duplication caches
const inProgressEvents = new Set();
const recentlyProcessedEvents = new Map();

function cleanUpOldProcessedEvents() {
  const now = Date.now();
  if (recentlyProcessedEvents.size > 200) {
    for (const [key, val] of recentlyProcessedEvents.entries()) {
      if ((now - val) > 30000) {
        recentlyProcessedEvents.delete(key);
      }
    }
  }
}

// The old "ONHAUS SYSTEM" footer injector is gone: the shop logo in each Flex
// header (utils/lineClient) carries the brand, so cards keep their own footers.

export async function GET() {
  return NextResponse.json({ status: "active", message: "pong" });
}

export async function POST(request) {
  try {
    const body = await request.json();
    const events = body.events || [];

    if (events.length === 0 || (events.length > 0 && events[0].replyToken === '00000000000000000000000000000000')) {
      return NextResponse.json({ success: true, message: 'Webhook verified' }, { status: 200 });
    }

    after(async () => {
      let handledLocally = false;

      // Run cleanup occasionally
      cleanupOldHistory().catch(e => console.error("Cleanup Error:", e));

      await Promise.allSettled(events.map(async (event) => {
        const eventId = event.webhookEventId || event.message?.id || event.replyToken;
        if (eventId) {
          const now = Date.now();
          if (inProgressEvents.has(eventId)) {
            console.log("Duplicate event ignored (in-progress in memory):", eventId);
            return;
          }
          const lastProcessed = recentlyProcessedEvents.get(eventId);
          if (lastProcessed && (now - lastProcessed) < 15000) {
            console.log("Duplicate event ignored (recently processed in memory):", eventId);
            return;
          }
          inProgressEvents.add(eventId);
        }

        try {
          if (event.type === 'message' && event.message?.id) {
            const messageId = event.message.id;
            const { supabase } = await import('../../../lib/supabaseClient');
            const { data: existingLock } = await supabase
              .from('yuzu_chat_history')
              .select('id')
              .eq('content', messageId)
              .eq('message_type', 'lock')
              .limit(1);

            if (existingLock && existingLock.length > 0) {
              console.log("Duplicate event ignored (found lock in DB):", messageId);
              return;
            }

            const groupId = event.source.groupId || event.source.userId;
            const userId = event.source.userId;
            await supabase.from('yuzu_chat_history').insert({
              group_id: groupId,
              user_id: userId,
              role: 'user',
              content: messageId,
              message_type: 'lock'
            });
          }

          if (event.type === 'message') {
          const groupId = event.source.groupId || event.source.userId;
          const userId = event.source.userId;

          // --- Handle Text Messages ---
          if (event.message.type === 'text') {
            const rawText = event.message.text.trim();
            const text = rawText.toLowerCase();
            
            // 0. Diagnostic Ping-Pong
            if (text === 'ping') {
              await client.replyMessage(event.replyToken, { type: 'text', text: 'pong 🏓' });
              handledLocally = true;
            } 
            
            // 1. Weather check (local helper)
            else if (text === 'อากาศ' || text === 'weather') {
              const weatherData = await getSchemaWeather();
              if (!weatherData) {
                await client.replyMessage(event.replyToken, { type: 'text', text: 'ไม่สามารถดึงข้อมูลสภาพอากาศได้ในขณะนี้' });
              } else {
                const flexMsg = formatWeatherFlex(weatherData);
                await client.replyMessage(event.replyToken, flexMsg);
              }
              handledLocally = true;
            } 
            
            // 2. HR Wrap Attendance Summary (local helper)
            else if (text === 'hr_wrap' || text === 'hrwrap' || text === 'summary') {
              const { supabase } = await import('../../../lib/supabaseClient');
              const { differenceInMinutes } = await import('date-fns');
              const { bkkDateStr, bkkHHMM, effectiveDaySlots, primarySlot, templateDow, templateRowFor } = await import('../../../utils/shiftCatalog');
              // Today in Asia/Bangkok; window starts at Bangkok midnight.
              const todayDateStr = bkkDateStr();
              const START_OF_DAY_UTC = new Date(`${todayDateStr}T00:00:00+07:00`);

              const { data: logs, error } = await supabase
                .from('attendance_logs')
                .select('*, employees(id, name, position)')
                .gte('timestamp', START_OF_DAY_UTC.toISOString())
                .order('timestamp', { ascending: true });

              if (error) {
                console.error('Attendance summary fetch error:', error);
                await client.replyMessage(event.replyToken, { type: 'text', text: 'ดึงสรุปการเข้างานไม่สำเร็จ ลองใหม่อีกครั้งครับ' });
                handledLocally = true;
                return;
              }

              // Today's schedule per person: roster rows (any status) → weekly template (Sunday = 0)
              const [{ data: rosterTxs }, { data: weeklyScheds }, { data: catalog }] = await Promise.all([
                supabase.from('roster_transactions').select('*').eq('date', todayDateStr),
                supabase.from('employee_schedules').select('employee_id, day_of_week, shift_id, is_off').eq('day_of_week', templateDow(todayDateStr)),
                supabase.from('shifts').select('*')
              ]);

              // Start of the earliest working slot today (lateness reference), or null
              const getScheduledStart = (empId) => {
                const slots = effectiveDaySlots({
                  txs: (rosterTxs || []).filter(t => String(t.employee_id) === String(empId)),
                  template: templateRowFor(weeklyScheds || [], empId, todayDateStr),
                  shifts: catalog || []
                });
                const primary = primarySlot(slots);
                return primary && !primary.isOff && primary.hasTime ? primary.start : null;
              };

              const summary = {};
              logs.forEach(log => {
                const name = log.employees?.name || 'Unknown';
                const empId = log.employees?.id || log.employee_id;
                const position = log.employees?.position || '-';
                if (!summary[name]) summary[name] = { name, empId, position, in: null, out: null };
                // keep the FIRST check-in of the day (logs are ascending) and the last check-out
                if (log.action_type === 'check_in' && !summary[name].in) summary[name].in = new Date(log.timestamp);
                if (log.action_type === 'check_out') summary[name].out = new Date(log.timestamp);
              });

              const summaryList = Object.values(summary).sort((a, b) => (a.in?.getTime() || 0) - (b.in?.getTime() || 0));
              const safeThaiTime = (date) => bkkHHMM(date);
              const todayStr = `${todayDateStr.slice(8, 10)}/${todayDateStr.slice(5, 7)}/${todayDateStr.slice(0, 4)}`;
              
              const contents = [];

              let count = 0;
              for (const s of summaryList) {
                count++;
                const inTime = s.in ? safeThaiTime(s.in) : '-';
                const outTime = s.out ? safeThaiTime(s.out) : '-';
                let durationStr = '-';
                if (s.in) {
                  const diff = differenceInMinutes(s.out || new Date(), s.in);
                  durationStr = `${Math.floor(diff / 60)}h ${diff % 60}m`;
                  if (!s.out) durationStr = 'กำลังทำงาน';
                }

                // Calculate late/on-time status
                let statusText = '';
                let statusColor = BRAND.neutral;
                const scheduledStart = getScheduledStart(s.empId);
                if (s.in && scheduledStart) {
                  const inTimeStr = safeThaiTime(s.in);
                  const diffMin = minutesAfter(inTimeStr, scheduledStart);
                  if (diffMin > LATE_GRACE_MINUTES) {
                    statusText = `สาย +${diffMin} นาที`;
                    statusColor = BRAND.errorRed; // late is a real problem: red
                  } else if (diffMin < -5) {
                    statusText = `มาเร็ว ${Math.abs(diffMin)} นาที`;
                    statusColor = BRAND.muted;
                  } else {
                    statusText = `ตรงเวลา`;
                    statusColor = BRAND.plum;
                  }
                }

                const rowContents = [
                  {
                    type: 'box', layout: 'horizontal',
                    contents: [
                      { type: 'text', text: s.name || '-', weight: 'bold', size: 'sm', color: BRAND.charcoal, flex: 3, wrap: true },
                      { type: 'text', text: s.position || '-', size: 'xs', color: BRAND.neutral, align: 'end', flex: 2 }
                    ]
                  },
                  {
                    type: 'box', layout: 'horizontal',
                    contents: [
                      { type: 'text', text: `เข้า ${inTime}`, size: 'xs', color: BRAND.muted, flex: 1 },
                      { type: 'text', text: `ออก ${outTime}`, size: 'xs', color: BRAND.muted, flex: 1 },
                      { type: 'text', text: durationStr, size: 'xs', color: (durationStr.includes('กำลัง') ? BRAND.plum : BRAND.charcoal), align: 'end', flex: 1, weight: 'bold' }
                    ]
                  }
                ];

                if (statusText) {
                  rowContents.push({
                    type: 'box', layout: 'horizontal', margin: 'xs',
                    contents: [
                      { type: 'text', text: statusText, size: 'xs', weight: 'bold', color: statusColor, flex: 2 },
                      ...(scheduledStart ? [{ type: 'text', text: `(กะ ${scheduledStart})`, size: 'xxs', color: BRAND.neutral, align: 'end', flex: 1 }] : [])
                    ]
                  });
                }

                contents.push({
                  type: 'box', layout: 'vertical', margin: 'md', spacing: 'sm',
                  contents: rowContents
                });
                contents.push({ type: 'separator', margin: 'md', color: BRAND.rule });
              }

              if (count === 0) {
                contents.push({ type: 'text', text: 'ยังไม่มีการลงเวลาวันนี้', margin: 'md', size: 'sm', color: BRAND.neutral, align: 'center' });
              }

              await client.replyMessage(event.replyToken, {
                type: 'flex',
                altText: `สรุปการเข้างาน ${todayStr}`,
                contents: {
                  type: 'bubble',
                  styles: { header: { backgroundColor: BRAND.plum }, body: { backgroundColor: BRAND.cream } },
                  header: {
                    type: 'box', layout: 'vertical', backgroundColor: BRAND.plum, paddingAll: '16px',
                    contents: [
                      { type: 'text', text: 'สรุปการเข้างาน', weight: 'bold', size: 'lg', color: BRAND.cream },
                      { type: 'text', text: todayStr, size: 'xs', color: BRAND.onPlum2, margin: 'xs' }
                    ]
                  },
                  body: { type: 'box', layout: 'vertical', paddingAll: '16px', contents: contents.length && contents[contents.length - 1].type === 'separator' ? contents.slice(0, -1) : contents }
                }
              });
              handledLocally = true;
            } 
            
            // 2.5 Espresso Shot Auto-Detection
            else if (isEspressoShotReport(rawText)) {
              if (await handleEspressoShotAnalysis(event, client, rawText, userId, groupId)) {
                handledLocally = true;
              }
            }
            
            // 3. Delegate Roster Commands
            else if (await handleRosterCommand(event, client, text, rawText, userId)) {
              handledLocally = true;
            } 
            
            // 4. Delegate Yuzu AI Chat Commands
            else if (await handleChatCommand(event, client, text, rawText, userId, groupId, request)) {
              handledLocally = true;
            } 
            
            // 5. Save non-yuzu regular chats to daily logs
            else {
              await saveMessage(groupId, userId, 'user', rawText, 'text');
            }
          } 
          
          // --- Handle Audio Messages ---
          else if (event.message.type === 'audio' && claudeEnabled()) {
            // Claude cannot transcribe audio: log the voice note silently, no AI call, no reply.
            await saveMessage(groupId, userId, 'user', '[ข้อความเสียง]', 'text');
          }
          else if (event.message.type === 'audio') {
            console.log("Yuzu Audio: Voice Message Received");
            try {
              const stream = await client.getMessageContent(event.message.id);
              const chunks = [];
              for await (const chunk of stream) chunks.push(chunk);
              const buffer = Buffer.concat(chunks);
              const base64 = buffer.toString('base64');

              const result = await transcribeAudio(base64, "audio/m4a");
              
              if (result.transcript) {
                await saveMessage(groupId, userId, 'user', `[Audio Transcribed] ${result.transcript}`, 'audio_transcript');
                
                if (result.hasTasks && result.tasks.length > 0) {
                  const { supabase } = await import('../../../lib/supabaseClient');
                  const empData = await getEmployeeByLineId(userId);
                  const senderName = empData ? (empData.nickname || empData.name) : 'ทีมงาน';

                  for (const taskItem of result.tasks) {
                    try {
                      await supabase.from('staff_tasks').insert({
                        description: taskItem,
                        assigned_to: senderName,
                        source_user_id: userId,
                        source_group_id: groupId,
                        source_message_id: event.message.id,
                        status: 'TODO',
                        created_at: new Date().toISOString()
                      });
                    } catch (tErr) {
                      console.warn("staff_tasks insert error:", tErr.message);
                    }
                  }

                  // Build Task Ingestion Flex Message
                  const taskBubbleContents = result.tasks.map((tText, i) => ({
                    type: 'box',
                    layout: 'horizontal',
                    spacing: 'sm',
                    margin: 'xs',
                    contents: [
                      { type: 'text', text: `${i + 1}.`, size: 'sm', color: BRAND.plum, weight: 'bold', flex: 1 },
                      { type: 'text', text: String(tText || '-'), size: 'sm', color: BRAND.charcoal, wrap: true, flex: 9 }
                    ]
                  }));

                  const taskFlexMsg = {
                    type: 'flex',
                    altText: `📌 บันทึก Task จากเสียงเรียบร้อยแล้ว (${result.tasks.length} รายการ)`,
                    contents: {
                      type: 'bubble',
                      size: 'mega',
                      styles: {
                        header: { backgroundColor: BRAND.plum },
                        body: { backgroundColor: BRAND.cream }
                      },
                      header: {
                        type: 'box',
                        layout: 'vertical',
                        backgroundColor: BRAND.plum,
                        paddingAll: '16px',
                        contents: [
                          {
                            type: 'text',
                            text: `บันทึกงานจากข้อความเสียง ${result.tasks.length} รายการ`,
                            color: BRAND.cream,
                            weight: 'bold',
                            size: 'md',
                            wrap: true
                          },
                          {
                            type: 'text',
                            text: `บันทึกโดย พี่${senderName}`,
                            color: BRAND.onPlum2,
                            size: 'xs',
                            margin: 'xs'
                          }
                        ]
                      },
                      body: {
                        type: 'box',
                        layout: 'vertical',
                        paddingAll: '16px',
                        spacing: 'sm',
                        contents: [
                          { type: 'text', text: 'ข้อความเสียง', size: 'xs', color: BRAND.neutral },
                          {
                            type: 'text',
                            text: `"${result.transcript || '-'}"`,
                            size: 'xs',
                            color: BRAND.muted,
                            wrap: true
                          },
                          { type: 'separator', margin: 'md', color: BRAND.rule },
                          {
                            type: 'text',
                            text: 'รายการงานที่บันทึก',
                            size: 'sm',
                            weight: 'bold',
                            color: BRAND.charcoal,
                            margin: 'md'
                          },
                          ...taskBubbleContents,
                          { type: 'separator', margin: 'md', color: BRAND.rule },
                          {
                            type: 'text',
                            text: 'บันทึกเข้ารายการงานของทีมแล้ว เปิดดูและเช็คในระบบได้ทันทีครับ',
                            size: 'xs',
                            color: BRAND.neutral,
                            wrap: true,
                            margin: 'xs'
                          }
                        ]
                      }
                    }
                  };

                  handledLocally = true;
                  await client.replyMessage(event.replyToken, taskFlexMsg);
                  await saveMessage(groupId, null, 'model', `[Auto Task Ingestion] ${result.tasks.join(', ')}`, 'text');
                } else {
                  let replyMsg = `👂 ยูซุฟังเสียงแล้ว สรุปได้ว่า:\n"${result.transcript}"\n(ไม่พบรายการคำสั่งงานในข้อความเสียงครับ)`;
                  handledLocally = true;
                  await client.replyMessage(event.replyToken, { type: 'text', text: replyMsg });
                  await saveMessage(groupId, null, 'model', replyMsg, 'text');
                }
              }
            } catch (audioError) {
              console.error("Audio Processing Error:", audioError);
            }
          }

          // --- Handle Image Messages ---
          else if (event.message.type === 'image') {
            console.log("Yuzu Vision: Image Received");
            try {
              const stream = await client.getMessageContent(event.message.id);
              const chunks = [];
              for await (const chunk of stream) chunks.push(chunk);
              const buffer = Buffer.concat(chunks);

              // Optimize image for Gemini Vision + Run Local QR & EasySlip Verification in PARALLEL
              const [base64, easySlipResult] = await Promise.all([
                (async () => {
                  try {
                    const optimizedBuffer = await sharp(buffer)
                      .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
                      .jpeg({ quality: 80 })
                      .toBuffer();
                    return optimizedBuffer.toString('base64');
                  } catch {
                    return buffer.toString('base64');
                  }
                })(),
                verifySlipWithEasySlip(buffer).catch((easySlipErr) => {
                  console.warn("[EasySlip Fast-Path] Error or bypass, falling back to vision flow:", easySlipErr?.message || easySlipErr);
                  return null;
                })
              ]);

              // ⚡ DUAL-ENGINE SLIP VERIFICATION (QR Detected on Image):
              // Always cross-check QR bank lookup with Gemini Vision OCR & Forensics
              // (Catches edited amounts on real QR codes AND prevents false-positive fake alerts when KTB/bank API lags!)
              if (easySlipResult && easySlipResult.hasQrPayload) {
                console.log(`[Dual-Engine Slip Check] QR detected (Ref: ${easySlipResult.transactionRef || 'N/A'}), cross-checking with Gemini Vision Forensics...`);
                const visionSlipResult = await classifyAndAnalyzeImage(base64, "image/jpeg", "", null, "", "ทีมงาน");
                const reconciled = await reconcileSlipVerification({
                  easySlipResult,
                  visionResult: visionSlipResult
                });

                if (reconciled.approved && reconciled.isSlip) {
                  handledLocally = true;
                  await handleSlipImage(event, client, buffer, userId, groupId, reconciled);
                  return;
                } else if (!reconciled.approved && reconciled.isSlip) {
                  handledLocally = true;
                  await handleFakeSlipAlert(event, client, buffer, userId, groupId, reconciled);
                  return;
                }
              }

              // Owner decision 2026-11-26: AI only for important work. Photos without a
              // payment QR (food, the shop, cats, cards) are logged silently. A slip shot on
              // a phone screen has no readable QR either, so a cheap fast-model check lets
              // those through to the slip reader below (owner report 2026-11-26).
              // Set YUZU_VISION_ALL_IMAGES=true in Vercel to read every photo again.
              if (process.env.YUZU_VISION_ALL_IMAGES !== 'true' && !(await looksLikePaymentSlip(base64))) {
                await saveMessage(groupId, userId, 'user', '[รูปภาพ]', 'image_description');
                handledLocally = true;
                return;
              }

              const configs = await getYuzuConfigs();
              const isBoss = await checkIsBoss(userId);

              const empData = await getEmployeeByLineId(userId);
              let friendlyName = empData ? (empData.nickname || empData.name) : null;

              // Resolve specific boss role
              let bossRole = null;
              if (userId === configs.father_uid) {
                bossRole = "พี่ฤ (บอส)";
                friendlyName = "พี่ฤ";
              } else if (userId === configs.mother_uid) {
                bossRole = "พี่แหม่ม (บอส)";
                friendlyName = "พี่แหม่ม";
              } else if (isBoss) {
                bossRole = "บอส";
                friendlyName = friendlyName || "บอส";
              }

              if (!friendlyName) {
                friendlyName = "พนักงาน";
              }

              let positionInstruction = "";
              if (!isBoss) {
                const position = empData?.position || "ทีมงาน";
                
                if (position.includes("Bar") || position.includes("Floor")) {
                  positionInstruction = configs['role_instruction_Bar&Floor'];
                } else if (position.includes("Kitchen") || position.includes("ครัว") || position.includes("Cooking")) {
                  positionInstruction = configs['role_instruction_Kitchen'];
                } else if (position.includes("Admin") || position.includes("จัดการ") || position.includes("Owner")) {
                  positionInstruction = configs['role_instruction_Admin'];
                }
              }

              const context = await getIngredientPrices();

              // Wait 800ms for images in the same batch to insert their lock rows
              const nowTime = Date.now();
              await new Promise(resolve => setTimeout(resolve, 800));

              const { supabase } = await import('../../../lib/supabaseClient');
              const tenSecondsAgo = new Date(nowTime - 10000).toISOString();
              const { data: recentLocks } = await supabase
                .from('yuzu_chat_history')
                .select('content, created_at')
                .eq('group_id', groupId)
                .eq('user_id', userId)
                .eq('message_type', 'lock')
                .gte('created_at', tenSecondsAgo);

              const sortedLocks = (recentLocks || []).sort((a, b) => {
                const timeA = new Date(a.created_at).getTime();
                const timeB = new Date(b.created_at).getTime();
                if (timeA !== timeB) return timeA - timeB;
                return a.content.localeCompare(b.content);
              });

              const currentMsgId = event.message.id;
              const isChosenOne = sortedLocks.length === 0 || sortedLocks[0].content === currentMsgId;

              // Local helper to process slip via 7-Point Reconciliation (including Synthetic Mini-QR lookup!)
              const processVisionSlip = async (visionRes) => {
                const reconciled = await reconcileSlipVerification({
                  easySlipResult,
                  visionResult: visionRes
                });
                if (reconciled.approved && reconciled.isSlip) {
                  await handleSlipImage(event, client, buffer, userId, groupId, reconciled);
                } else {
                  await handleFakeSlipAlert(event, client, buffer, userId, groupId, reconciled);
                }
              };

              // Local helper to handle non-slip (operational/reports/etc.) images
              const handleNonSlipImage = async (resVal, imgBuffer) => {
                const oneMinuteAgo = new Date(Date.now() - 60000).toISOString();
                const { data: recentReports } = await supabase
                  .from('yuzu_chat_history')
                  .select('id')
                  .eq('user_id', userId)
                  .eq('message_type', 'espresso_report')
                  .gte('created_at', oneMinuteAgo)
                  .limit(1);

                if (recentReports && recentReports.length > 0) {
                  console.log("Yuzu Image Redundancy Filter: Uploading espresso shot photo silently.");
                  const fileName = `shot_${Date.now()}_${userId}_${event.message.id}.jpg`;
                  const { error: uploadError } = await supabase.storage
                    .from('yuzu-slips')
                    .upload(fileName, imgBuffer, { contentType: 'image/jpeg' });

                  let imageUrl = null;
                  if (!uploadError) {
                    const { data: linkData } = supabase.storage.from('yuzu-slips').getPublicUrl(fileName);
                    imageUrl = linkData?.publicUrl;
                  }

                  await saveMessage(groupId, userId, 'user', `[ภาพประกอบช็อตกาแฟ] ${imageUrl || ''}`, 'image_description');
                  handledLocally = true;
                  return;
                }

                const now = Date.now();
                const lastReplyTime = lastVisionReplyTime.get(groupId) || 0;
                // ป้องกันตอบซ้ำซ้อนสำหรับภาพงานปฏิบัติการทั่วไป (เช่น ดอกไม้, จัดเตรียมของ, ครัว) ในช่วง 90 วินาที
                let hasRecentReply = (now - lastReplyTime) < 90000;

                if (!hasRecentReply) {
                  const ninetySecondsAgo = new Date(now - 90000).toISOString();
                  const { data: recentReplies } = await supabase
                    .from('yuzu_chat_history')
                    .select('id')
                    .eq('group_id', groupId)
                    .eq('role', 'model')
                    .gte('created_at', ninetySecondsAgo)
                    .limit(1);
                  if (recentReplies && recentReplies.length > 0) {
                    hasRecentReply = true;
                  }
                }

                if (hasRecentReply) {
                  console.log("Yuzu Vision Redundancy Filter: Anti-spam triggered (recent reply within 90s). Logging photo silently.");
                  await saveMessage(groupId, userId, 'user', `[ภาพประกอบเพิ่มเติม] ${resVal.shortDescription || 'รูปภาพ'}`, 'image_description');
                  handledLocally = true;
                  return;
                }

                await saveMessage(groupId, userId, 'user', resVal.shortDescription, 'image_description');

                if (resVal.shouldReply) {
                  handledLocally = true;
                  lastVisionReplyTime.set(groupId, now);
                  await client.replyMessage(event.replyToken, { type: 'text', text: resVal.analysis });
                  await saveMessage(groupId, null, 'model', resVal.analysis, 'text');
                }
              };

              if (isChosenOne) {
                // Analyze the first image to determine whether it is a slip/business card or an operational report
                console.log(`Yuzu Vision Batching: Chosen one (${currentMsgId}) analyzing first image...`);
                const result = await classifyAndAnalyzeImage(base64, "image/jpeg", context, bossRole, positionInstruction, friendlyName);

                if (result.isFakeOrAi || result.isSlip) {
                  // Write slip_batch_approved flag to DB so other slips in the same batch are processed individually
                  await supabase.from('yuzu_chat_history').insert({
                    group_id: groupId,
                    user_id: userId,
                    role: 'system',
                    content: currentMsgId,
                    message_type: 'slip_batch_approved'
                  });

                  handledLocally = true;
                  await processVisionSlip(result);
                } else if (result.isBusinessCard) {
                  // Write approval flag to DB so batch doesn't merge business cards as reports
                  await supabase.from('yuzu_chat_history').insert({
                    group_id: groupId,
                    user_id: userId,
                    role: 'system',
                    content: currentMsgId,
                    message_type: 'slip_batch_approved'
                  });

                  handledLocally = true;
                  await handleBusinessCardImage(event, client, result, userId, groupId);
                } else {
                  // Operational report batch: write report_batch_taken flag so subsequent report photos in the same batch don't spam replies
                  await supabase.from('yuzu_chat_history').insert({
                    group_id: groupId,
                    user_id: userId,
                    role: 'system',
                    content: currentMsgId,
                    message_type: 'report_batch_taken'
                  });

                  // Gather other images
                  const batchMsgIds = sortedLocks.map(l => l.content);
                  console.log(`Yuzu Vision Batching: Processing batch as report:`, batchMsgIds);

                  const base64Images = [];
                  for (const msgId of batchMsgIds) {
                    if (msgId === currentMsgId) {
                      base64Images.push(base64);
                    } else {
                      try {
                        const imgStream = await client.getMessageContent(msgId);
                        const imgChunks = [];
                        for await (const chunk of imgStream) imgChunks.push(chunk);
                        const imgBuffer = Buffer.concat(imgChunks);
                        base64Images.push(imgBuffer.toString('base64'));
                      } catch (downloadErr) {
                        console.error(`Failed to download image ${msgId} in batch:`, downloadErr);
                      }
                    }
                  }

                  let finalResult = result;
                  if (base64Images.length > 1) {
                    finalResult = await classifyAndAnalyzeImage(base64Images, "image/jpeg", context, bossRole, positionInstruction, friendlyName);
                  }

                  if (finalResult.isBusinessCard) {
                    handledLocally = true;
                    await handleBusinessCardImage(event, client, finalResult, userId, groupId);
                  } else {
                    await handleNonSlipImage(finalResult, buffer);
                  }
                }
              } else {
                // Not the chosen one: Wait for the chosen one's classification decision
                console.log(`Yuzu Vision Batching: Message ${currentMsgId} waiting for chosen one's decision...`);
                await new Promise(resolve => setTimeout(resolve, 1800));

                const fifteenSecondsAgo = new Date(nowTime - 15000).toISOString();
                const { data: decision } = await supabase
                  .from('yuzu_chat_history')
                  .select('message_type')
                  .eq('group_id', groupId)
                  .eq('user_id', userId)
                  .in('message_type', ['slip_batch_approved', 'report_batch_taken'])
                  .gte('created_at', fifteenSecondsAgo);

                const hasSlipBatchApproved = decision && decision.some(d => d.message_type === 'slip_batch_approved');
                const hasReportBatchTaken = decision && decision.some(d => d.message_type === 'report_batch_taken');

                if (hasReportBatchTaken && !hasSlipBatchApproved) {
                  // Skip reply as this batch is already handled as a report batch
                  console.log(`Yuzu Vision Batching: Message ${currentMsgId} is part of report batch. Skipping reply.`);
                  await saveMessage(groupId, userId, 'user', `[ภาพประกอบเพิ่มเติม]`, 'image_description');
                  handledLocally = true;
                  return;
                }

                // If it is a slip/business card batch (or fallback to individual processing)
                console.log(`Yuzu Vision Batching: Message ${currentMsgId} proceeding individually.`);
                const result = await classifyAndAnalyzeImage(base64, "image/jpeg", context, bossRole, positionInstruction, friendlyName);

                if (result.isFakeOrAi || result.isSlip) {
                  handledLocally = true;
                  await processVisionSlip(result);
                } else if (result.isBusinessCard) {
                  handledLocally = true;
                  await handleBusinessCardImage(event, client, result, userId, groupId);
                } else {
                  await handleNonSlipImage(result, buffer);
                }
              }
            } catch (visionError) {
              console.error("Vision Processing Error:", visionError);
            }
          }

          // --- Handle Location Messages ---
          // No AI call and no reply: there is no location-based check-in flow, so a shared
          // location is only logged to the chat history.
          else if (event.message.type === 'location') {
            const { latitude, longitude, address } = event.message;
            try {
              await saveMessage(groupId, userId, 'user', `[Location Message] ${address || 'Coordinates'} (${latitude}, ${longitude})`, 'location');
            } catch (locationError) {
              console.error("Location Processing Error:", locationError);
            }
            handledLocally = true;
          }
        } 
        
        // --- Handle Postback Events ---
        else if (event.type === 'postback') {
          const groupId = event.source.groupId || event.source.userId;
          const userId = event.source.userId;
          const queryParams = new URLSearchParams(event.postback.data);
          const action = queryParams.get('action');

          // 1. Roster postbacks
          if (await handleRosterPostback(event, client, action, queryParams, userId, groupId)) {
            handledLocally = true;
          } 
          // 2. Stock postbacks
          else {
            const stockResult = await handleStockPostback(event, client, action, queryParams, userId);
            if (stockResult.handled) {
              handledLocally = true;
            } 
            // 3. Chat postbacks
            else if (await handleChatPostback(event, client, action, queryParams, userId)) {
              handledLocally = true;
            }
          }
        }
        
        // --- Handle Follow (Add Friend) Events ---
        else if (event.type === 'follow') {
          const welcomeText = "สวัสดีครับ ยูซุยินดีต้อนรับครับ 🍊 ยูซุเป็นผู้จัดการร้าน AI ประจำร้าน In The Haus ครับ สามารถสอบถามเรื่องตารางงาน สรุปยอดขาย เช็คสภาพอากาศ หรือข้อมูลระบบอื่นๆ ได้เลยครับ";
          await client.replyMessage(event.replyToken, { type: 'text', text: welcomeText });
          handledLocally = true;
        }
        
        // --- Handle Join Group Events ---
        else if (event.type === 'join') {
          const welcomeGroupText = "สวัสดีครับทุกคนในกลุ่ม! 🍊 ยูซุเป็นผู้จัดการร้าน AI ของร้าน In The Haus เข้าร่วมกลุ่มเรียบร้อยครับ ทุกคนสามารถเรียกใช้งานยูซุได้โดยพิมพ์ขึ้นต้นว่า 'yuzu' หรือ 'ยูซุ' นะครับ (เช่น 'yuzu ขอตารางงานวันนี้' หรือ 'yuzu ยอดขายเมื่อวานเป็นอย่างไร') เพื่อให้ระบบและร้านของเราทำงานได้อย่างราบรื่นครับ";
          await client.replyMessage(event.replyToken, { type: 'text', text: welcomeGroupText });
          handledLocally = true;
        }
        
        // --- Handle Member Joined Group Events ---
        else if (event.type === 'memberJoined') {
          const welcomeMemberText = "ยินดีต้อนรับสมาชิกใหม่เข้าสู่กลุ่มครับ! 🍊 ผมชื่อยูซุ เป็นผู้จัดการร้าน AI นะครับ หากมีข้อมูลตารางงานหรือการรายงานระบบจุดไหนให้ช่วยประสานงาน เรียกใช้ผมได้ตลอดเวลาเลยครับ";
          await client.replyMessage(event.replyToken, { type: 'text', text: welcomeMemberText });
          handledLocally = true;
        }
        } catch (err) {
          console.error("Error processing event:", err);
        } finally {
          if (eventId) {
            inProgressEvents.delete(eventId);
            recentlyProcessedEvents.set(eventId, Date.now());
            cleanUpOldProcessedEvents();
          }
        }
      }));

      // Forward to GAS if it's from the original Nakhon Phanom chat group and wasn't local-only
      const isFromOriginalGroup = events.some(e => e.source?.groupId === 'C1210c7a0601b5a675060e312efe10bff');
      if (isFromOriginalGroup && !handledLocally) {
        try {
          await fetch('https://script.google.com/macros/s/AKfycbyJ5WFOFmjwVJWoIUer6dwxHdeSShDvUfSWU0NNfsIH8Ek9WguCAzJG9QSbK5g77MH6/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
        } catch (gasError) {
          console.error("Error forwarding to GAS:", gasError);
        }
      }
    });

    return NextResponse.json({ success: true, message: 'Processing in background' });

  } catch (error) {
    console.error("Webhook Proxy Error:", error);
    return NextResponse.json({ success: false }, { status: 200 });
  }
}