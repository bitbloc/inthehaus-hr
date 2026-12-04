import { NextResponse } from 'next/server';
import { supabase } from '../../../../lib/supabaseClient';
import { verifyShopToken, verifyNfcStationToken } from '../shop-token/route';
import { getKpiState } from '../../../../lib/kpi';
import { LATE_GRACE_MINUTES, minutesAfter } from '../../../../utils/attendance';
import {
  bkkDateStr,
  bkkHHMM,
  effectiveDaySlots,
  templateDow,
  templateRowFor
} from '../../../../utils/shiftCatalog';
import { slotForCheckIn } from '../../../../utils/shiftStatus';
import { isDuplicatePunch, photoState, toPunchRecord } from '../../../../utils/punchProof';

// Shop Coordinates (In The Haus Nakhon Phanom)
const SHOP_LAT = 17.39009845004315;
const SHOP_LONG = 104.7929558480443;
const ALLOWED_RADIUS_KM = 0.08; // 80 meters

/**
 * Haversine formula for server-side distance validation
 */
function calculateDistanceInKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth radius in km
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export async function POST(request) {
  try {
    const body = await request.json();
    const {
      userId,
      latitude,
      longitude,
      accuracy,
      qrToken,
      nfcToken,
      nfcStation,
      photoBase64,
      moodStatus,
      deviceInfo,
      actionType: requestedAction
    } = body;

    if (!userId) {
      return NextResponse.json({ success: false, error: "Missing user identity" }, { status: 400 });
    }

    // 1. Authenticate Employee
    const { data: employee, error: empErr } = await supabase
      .from('employees')
      .select('*')
      .or(`line_user_id.eq.${userId},line_bot_id.eq.${userId}`)
      .maybeSingle();

    if (empErr || !employee) {
      return NextResponse.json({
        success: false,
        error: "ไม่พบข้อมูลพนักงานในระบบ กรุณาติดต่อผู้จัดการเพื่อลงทะเบียนเข้าสู่ระบบ In The Haus"
      }, { status: 404 });
    }

    if (employee.is_active === false) {
      return NextResponse.json({
        success: false,
        error: "บัญชีของคุณอยู่ระหว่างรอการอนุมัติสิทธิ์การใช้งานจากผู้จัดการ"
      }, { status: 403 });
    }

    // 2. Validate Proof of Presence (Multi-Factor: NFC Tag OR QR Token OR Geofence)
    let verificationMethod = 'GPS';
    let verifiedNfcStation = null;
    let isLocationValid = false;

    const nfcCheck = nfcToken ? verifyNfcStationToken(nfcToken, nfcStation) : { valid: false, stationId: null };

    if (nfcCheck.valid) {
      verificationMethod = 'NFC_TAG';
      verifiedNfcStation = nfcCheck.stationId || nfcStation || 'SHOP_NFC';
      isLocationValid = true;
    } else if (qrToken && verifyShopToken(qrToken)) {
      verificationMethod = 'QR_CODE';
      isLocationValid = true;
    } else if (latitude !== undefined && longitude !== undefined && latitude !== null && longitude !== null) {
      const distanceKm = calculateDistanceInKm(latitude, longitude, SHOP_LAT, SHOP_LONG);
      
      // Allow slight GPS drift if accuracy is wider
      const maxAllowed = accuracy && accuracy > 50 ? ALLOWED_RADIUS_KM + 0.04 : ALLOWED_RADIUS_KM;
      
      if (distanceKm <= maxAllowed) {
        isLocationValid = true;
        verificationMethod = 'GPS';
      } else {
        return NextResponse.json({
          success: false,
          error: `คุณอยู่ห่างจากร้าน In The Haus เกินกำหนด (${(distanceKm * 1000).toFixed(0)} เมตร) กรุณาอยู่ในพื้นที่ร้าน หรือแตะแผ่น NFC ที่เคาน์เตอร์เพื่อลงเวลา`,
          distanceMeters: Math.round(distanceKm * 1000)
        }, { status: 400 });
      }
    } else {
      return NextResponse.json({
        success: false,
        error: "ไม่สามารถระบุตำแหน่งพิกัดได้ กรุณาเปิด GPS หรือแตะแผ่น NFC ของร้านเพื่อลงเวลา"
      }, { status: 400 });
    }

    // 3. Determine Action (Smart Check-in / Check-out & Overnight Resolution)
    // IMPORTANT: attendance_logs has (id, employee_id, action_type, timestamp) - NO created_at column!
    const { data: lastLog, error: lastLogErr } = await supabase
      .from('attendance_logs')
      .select('id, action_type, timestamp, photo_url, verification_method')
      .eq('employee_id', employee.id)
      .order('timestamp', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (lastLogErr) {
      console.warn("attendance_logs lastLog query warning:", lastLogErr);
    }

    const serverNow = new Date();
    const serverTimestamp = serverNow.toISOString();

    let action = 'check_in';
    let duration = null;

    if (lastLog) {
      const lastTime = new Date(lastLog.timestamp);
      const diffMs = serverNow - lastTime;
      const diffHours = diffMs / (1000 * 60 * 60);

      if (lastLog.action_type === 'check_in') {
        // If last punch was check_in within 18 hours, this is check_out
        if (diffHours <= 18) {
          action = 'check_out';
          const totalMinutes = Math.floor(diffMs / (1000 * 60));
          const hours = Math.floor(totalMinutes / 60);
          const minutes = totalMinutes % 60;
          duration = { hours, minutes, totalMinutes };
        } else {
          // More than 18 hours -> New day check_in (auto-reset)
          action = 'check_in';
        }
      } else {
        // Last punch was check_out -> New check_in
        action = 'check_in';
      }
    }

    // If client explicitly requested an action, respect it if valid
    if (requestedAction === 'check_in' || requestedAction === 'check_out') {
      action = requestedAction;
      // If client requests check_out but duration wasn't computed from lastLog, calculate it if lastLog is check_in
      if (action === 'check_out' && !duration && lastLog && lastLog.action_type === 'check_in') {
        const lastTime = new Date(lastLog.timestamp);
        const diffMs = Math.max(0, serverNow - lastTime);
        const totalMinutes = Math.floor(diffMs / (1000 * 60));
        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;
        duration = { hours, minutes, totalMinutes };
      }
    }

    // 3a. Retry guard. The phone repeats a punch when it never got the answer to the
    // first one (dropped signal, timeout). That first punch is already stored, so
    // answer with it instead of writing the same action twice.
    if (isDuplicatePunch(lastLog, action, serverNow)) {
      const record = toPunchRecord(lastLog);
      return NextResponse.json({
        success: true,
        alreadySaved: true,
        action,
        timestamp: lastLog.timestamp,
        verificationMethod: lastLog.verification_method || verificationMethod,
        nfcStation: verifiedNfcStation,
        duration: null,
        record,
        photo: photoState({ requested: false, saved: record.hasPhoto }),
        punchResult: {
          action,
          statusCategory: 'ALREADY_SAVED',
          statusLabel: 'บันทึกไว้แล้ว ไม่บันทึกซ้ำ',
          isLate: false,
          lateMinutes: 0,
          timeFormatted: record.time,
          dateFormatted: record.date,
          shiftInfo: null,
          duration: null
        },
        employee: {
          id: employee.id,
          name: employee.name,
          nickname: employee.nickname,
          position: employee.position,
          photo_url: employee.photo_url
        },
        logId: lastLog.id
      });
    }

    // 3b. Monthly team KPI: after the skip window, check-in waits until it is done.
    // Check-out is never blocked. getKpiState fails open on any error.
    if (action === 'check_in') {
      const kpi = await getKpiState(supabase, employee, { touch: true, now: serverNow });
      if (kpi.required && kpi.overdue) {
        return NextResponse.json({
          success: false,
          code: 'KPI_REQUIRED',
          error: 'เลยกำหนดข้ามแล้ว ต้องทำแบบวัดผลประจำเดือนก่อนลงเวลาเข้างาน'
        }, { status: 409 });
      }
    }

    // 4. Calculate Punctuality & Shift Context (Asia/Bangkok, immune to server OS timezone)
    const todayDateStr = bkkDateStr(serverNow);
    const timeFormatted = bkkHHMM(serverNow);

    const empPos = (employee.position || '').toLowerCase();
    const isOwner = empPos.includes('owner') || empPos.includes('ceo');

    let shiftInfo = null;
    let statusCategory = 'ON_TIME'; // 'ON_TIME' | 'LATE' | 'OFF_DAY' | 'NO_SHIFT' | 'CHECKED_OUT'
    let statusLabel = 'เข้างานตรงเวลา (ปกติ ✅)';
    let isLate = false;
    let lateMinutes = 0;

    if (action === 'check_in') {
      if (isOwner) {
        statusCategory = 'ON_TIME';
        statusLabel = 'เข้างานสำเร็จ (👑 ผู้บริหาร)';
        shiftInfo = { name: '👑 ผู้บริหาร', startTime: null, endTime: null, isOff: false, isOwner: true };
      } else {
        // Today's slots: roster rows (any status, possibly MAIN + SPLIT/OT) win,
        // else the weekly template (Sunday = 0). Lateness uses the slot this check-in
        // belongs to (split day: the later slot when it starts within 2 h; see slotForCheckIn).
        const [{ data: txs }, { data: templates }, { data: catalog }] = await Promise.all([
          supabase
            .from('roster_transactions')
            .select('*')
            .eq('employee_id', employee.id)
            .eq('date', todayDateStr),
          supabase
            .from('employee_schedules')
            .select('employee_id, day_of_week, shift_id, is_off')
            .eq('employee_id', employee.id)
            .eq('day_of_week', templateDow(todayDateStr)),
          supabase.from('shifts').select('*')
        ]);

        const slots = effectiveDaySlots({
          txs: txs || [],
          template: templateRowFor(templates || [], employee.id, todayDateStr),
          shifts: catalog || []
        });
        const primary = slotForCheckIn(slots, timeFormatted);

        if (primary && primary.isOff) {
          statusCategory = 'OFF_DAY';
          statusLabel = 'เข้างานวันหยุด (ทำงานกะพิเศษ 🌟)';
          shiftInfo = { name: 'วันหยุด (OFF)', startTime: null, endTime: null, isOff: true };
        } else if (primary && primary.hasTime) {
          const diff = minutesAfter(timeFormatted, primary.start);

          shiftInfo = {
            name: primary.label,
            startTime: primary.start,
            endTime: primary.end || null,
            isOff: false
          };

          if (diff > LATE_GRACE_MINUTES) {
            statusCategory = 'LATE';
            isLate = true;
            lateMinutes = diff;
            statusLabel = `เข้างานสาย (+${diff} นาที ⚠️)`;
          } else {
            statusCategory = 'ON_TIME';
            isLate = false;
            lateMinutes = 0;
            statusLabel = 'เข้างานตรงเวลา (ปกติ ✅)';
          }
        } else {
          statusCategory = 'NO_SHIFT';
          statusLabel = 'เข้างานสำเร็จ (นอกตารางกะ)';
          shiftInfo = null;
        }
      }

      // Back from a mid-day errand: a check-in after a check-out earlier today is a return,
      // not a late arrival. Staff check out when they step out so the gap shows in the system.
      if (lastLog && lastLog.action_type === 'check_out') {
        const lastOut = new Date(lastLog.timestamp);
        const sameBkkDay = bkkDateStr(lastOut) === todayDateStr;
        const awayMins = Math.floor((serverNow - lastOut) / 60000);
        if (sameBkkDay && awayMins >= 0 && awayMins < 12 * 60) {
          const h = Math.floor(awayMins / 60);
          const m = awayMins % 60;
          statusCategory = 'RETURN';
          isLate = false;
          lateMinutes = 0;
          statusLabel = `กลับเข้างาน (ออกไป ${h > 0 ? `${h} ชม. ` : ''}${m} น.)`;
        }
      }
    } else {
      // Check-out
      statusCategory = 'CHECKED_OUT';
      if (duration) {
        statusLabel = `ออกงานเรียบร้อย (${duration.hours} ชม. ${duration.minutes} น. 🌙)`;
      } else {
        statusLabel = 'ลงเวลาออกงานสำเร็จ 🌙';
      }
    }

    // 5. Upload Photo to Supabase Storage (if provided)
    let photoUrl = null;
    if (photoBase64 && typeof photoBase64 === 'string') {
      try {
        const rawBase64 = photoBase64.includes(',') ? photoBase64.split(',')[1] : photoBase64;
        const buffer = Buffer.from(rawBase64, 'base64');
        const fileName = `${employee.id}_${action}_${Date.now()}.jpg`;

        const { error: uploadErr } = await supabase.storage
          .from('checkin-photos')
          .upload(fileName, buffer, { contentType: 'image/jpeg', upsert: true });

        if (!uploadErr) {
          const { data: { publicUrl } } = supabase.storage.from('checkin-photos').getPublicUrl(fileName);
          photoUrl = publicUrl;
        } else {
          // Fallback to yuzu-images bucket
          const { error: fallbackErr } = await supabase.storage
            .from('yuzu-images')
            .upload(fileName, buffer, { contentType: 'image/jpeg', upsert: true });
          if (!fallbackErr) {
            const { data: { publicUrl } } = supabase.storage.from('yuzu-images').getPublicUrl(fileName);
            photoUrl = publicUrl;
          }
        }
      } catch (uploadException) {
        console.warn("Checkin photo upload warning:", uploadException);
      }
    }

    // 6. Insert Log with Server-Authority Timestamp into attendance_logs
    const insertPayload = {
      employee_id: employee.id,
      action_type: action,
      timestamp: serverTimestamp,
      photo_url: photoUrl,
      location: latitude && longitude ? `(${longitude},${latitude})` : null,
      verification_method: verificationMethod,
      accuracy_meters: accuracy || null,
      mood_status: moodStatus || null,
      device_info: verifiedNfcStation
        ? { ...(typeof deviceInfo === 'object' && deviceInfo ? deviceInfo : {}), nfcStation: verifiedNfcStation }
        : (deviceInfo || null)
    };

    const { data: insertedLog, error: insertErr } = await supabase
      .from('attendance_logs')
      .insert(insertPayload)
      .select()
      .single();

    if (insertErr) {
      console.error("Attendance log insert error:", insertErr);
      throw insertErr;
    }

    // 7. Proof for the phone: the row as the database returned it after the insert.
    // No row back means we cannot say it is stored, so this is not a success.
    const record = toPunchRecord(insertedLog);
    if (!record?.id) {
      throw new Error('บันทึกเวลาแล้วแต่ระบบไม่ได้ยืนยันกลับมา');
    }

    return NextResponse.json({
      success: true,
      alreadySaved: false,
      action,
      timestamp: insertedLog.timestamp || serverTimestamp,
      verificationMethod,
      nfcStation: verifiedNfcStation,
      duration,
      record,
      photo: photoState({ requested: Boolean(photoBase64), saved: record.hasPhoto }),
      punchResult: {
        action,
        statusCategory, // 'ON_TIME' | 'LATE' | 'OFF_DAY' | 'NO_SHIFT' | 'CHECKED_OUT'
        statusLabel,
        isLate,
        lateMinutes,
        timeFormatted,
        dateFormatted: todayDateStr,
        shiftInfo,
        duration
      },
      employee: {
        id: employee.id,
        name: employee.name,
        nickname: employee.nickname,
        position: employee.position,
        photo_url: employee.photo_url
      },
      logId: insertedLog?.id
    });

  } catch (error) {
    console.error("Punch API Error:", error);
    return NextResponse.json({
      success: false,
      error: error.message || "เกิดข้อผิดพลาดในการลงเวลา กรุณาลองใหม่อีกครั้ง"
    }, { status: 500 });
  }
}
