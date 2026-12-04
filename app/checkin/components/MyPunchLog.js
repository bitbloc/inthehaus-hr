"use client";
/* "Your records in the system" (Brand v2, text only).
 * Every row here was read back from the database by /api/checkins/mine, so what the
 * staff sees is what is stored, not what the phone thinks it sent. Times are the
 * server's, already in Asia/Bangkok. */

const ACTION_TH = { check_in: "เข้างาน", check_out: "ออกงาน" };

function dayNote(logDate, today) {
  if (!logDate || !today || logDate === today) return "";
  const diff = Math.round((new Date(`${today}T00:00:00Z`) - new Date(`${logDate}T00:00:00Z`)) / 86400000);
  return diff === 1 ? "เมื่อวาน" : logDate.slice(5).split("-").reverse().join("/");
}

export default function MyPunchLog({ logs, today, checkedAt, loading, error, onRefresh }) {
  const known = Array.isArray(logs);

  return (
    <section aria-label="บันทึกของคุณในระบบ" className="w-full bg-cream border border-rule">
      <div className="px-4 py-3 border-b border-rule flex items-baseline justify-between gap-3">
        <h3 className="text-base font-semibold text-charcoal">บันทึกของคุณในระบบ</h3>
        <span className="font-num text-xs text-neutral tracking-[0.08em]">MY RECORD</span>
      </div>

      {error ? (
        <p role="alert" className="px-4 py-3 text-base text-error">
          อ่านบันทึกจากระบบไม่ได้ ตอนนี้จึงยังยืนยันไม่ได้ กดตรวจอีกครั้งเมื่อมีสัญญาณ
        </p>
      ) : !known ? (
        <p className="px-4 py-3 text-base text-neutral">กำลังอ่านจากระบบ…</p>
      ) : logs.length === 0 ? (
        <p className="px-4 py-3 text-base text-subtle">ยังไม่มีบันทึกเข้า-ออกงานของรอบนี้</p>
      ) : (
        <ul className="divide-y divide-rule">
          {logs.map((log) => {
            const note = dayNote(log.date, today);
            return (
              <li key={log.id} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-base font-semibold text-charcoal">
                    {ACTION_TH[log.action] || log.action}
                    {note && <span className="font-normal text-neutral"> · {note}</span>}
                  </p>
                  <p className="text-sm text-neutral">
                    เลขที่ <span className="font-num">#{log.id}</span>
                    {" · "}
                    {log.hasPhoto ? "มีรูปถ่าย" : <span className="text-plum font-semibold">ไม่มีรูปถ่าย</span>}
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="font-num text-xl text-charcoal">{log.time}</span>
                  <span className="text-sm font-semibold text-charcoal border border-charcoal px-2 py-1">บันทึกแล้ว</span>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="border-t border-rule px-4 py-2 flex items-center justify-between gap-3">
        <p className="text-sm text-neutral" aria-live="polite">
          {loading
            ? "กำลังตรวจกับระบบ…"
            : checkedAt
              ? <>อ่านจากระบบเมื่อ <span className="font-num">{checkedAt}</span></>
              : "ยังไม่ได้ตรวจกับระบบ"}
        </p>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="min-h-11 px-3 text-base font-semibold text-plum underline underline-offset-4 disabled:opacity-50"
        >
          ตรวจอีกครั้ง
        </button>
      </div>
    </section>
  );
}
