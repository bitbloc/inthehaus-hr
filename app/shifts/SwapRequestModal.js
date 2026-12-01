import { useEffect, useRef, useState } from "react";
import { format, parseISO } from "date-fns";
import { th } from "date-fns/locale";
import { toMinutes } from "../../utils/shiftCatalog";
import { createShiftLookup } from "../../utils/shiftStatus";
import { plainText } from "../admin/roster/_components/rosterHelpers";

// [start, end) in minutes from midnight of the shift date; end <= start means overnight (+1440).
const minuteRange = (start, end) => {
  const s = toMinutes(start);
  let e = toMinutes(end);
  if (s === null || e === null) return null;
  if (e <= s) e += 1440;
  return [s, e];
};
const rangesOverlap = (a, b) => a[0] < b[1] && b[0] < a[1];

export default function SwapRequestModal({
  isOpen,
  onClose,
  currentUser,
  shiftDate,
  shiftData,
  employees,
  schedules,
  overrides,
  shifts
}) {
  const [step, setStep] = useState(1);
  const [actionType, setActionType] = useState(null); // 'GIVE_AWAY' | 'TRADE'
  const [selectedPeer, setSelectedPeer] = useState(null);
  const [note, setNote] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const headingRef = useRef(null);

  useEffect(() => {
    if (isOpen) headingRef.current?.focus();
  }, [isOpen]);

  if (!isOpen) return null;

  // Every slot of the day comes from the shared resolver: roster rows (custom times
  // respected) → weekly template (Sunday = 0). "Double" = more than one working slot that day.
  const lookup = createShiftLookup({ txs: overrides, templates: schedules, shifts });
  const workingSlots = (empId) => lookup.slotsFor(empId, shiftDate).filter((sl) => !sl.isOff);
  const userIsDouble = workingSlots(currentUser.id).length > 1;
  const myRange = minuteRange(shiftData.start_time, shiftData.end_time);

  const validPeers = employees.filter((emp) => {
    if (String(emp.id) === String(currentUser.id)) return false;
    if (emp.position !== currentUser.position) return false;

    const peerSlots = workingSlots(emp.id);
    const isPeerOff = peerSlots.length === 0;
    const peerIsDouble = peerSlots.length > 1;

    if (actionType === "GIVE_AWAY") {
      if (isPeerOff) return true;
      if (peerIsDouble) return false;
      if (!myRange) return false;
      // Peer can take it only if none of their slots overlaps mine (works across midnight)
      return peerSlots.every((sl) => {
        const r = minuteRange(sl.start, sl.end);
        return r !== null && !rangesOverlap(myRange, r);
      });
    }

    if (actionType === "TRADE") {
      if (isPeerOff) return false;
      if (userIsDouble) return peerIsDouble;
      return !peerIsDouble;
    }

    return false;
  });

  const handleSubmit = async () => {
    setIsLoading(true);
    setErrorMsg("");
    try {
      const res = await fetch("/api/shift-swap/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requester_id: currentUser.id,
          target_date: shiftDate,
          old_shift_id: shiftData.shift_id,
          type: actionType,
          target_peer_id: selectedPeer?.id || null,
          notes: note
        })
      });
      const data = await res.json();
      if (data.success) {
        onClose();
      } else {
        setErrorMsg(data.error || "ไม่สามารถส่งคำขอได้");
      }
    } catch (e) {
      setErrorMsg("เกิดข้อผิดพลาดในการส่งคำขอ");
    } finally {
      setIsLoading(false);
    }
  };

  const typeLabel = actionType === "GIVE_AWAY" ? "ยกกะให้" : "แลกกะ";
  const outlineBtn = "min-h-12 px-4 border border-charcoal bg-cream text-base text-charcoal hover:bg-paper-2 transition-colors duration-150";
  const primaryBtn = "min-h-12 px-4 bg-charcoal hover:bg-charcoal-2 text-cream text-base font-semibold transition-colors duration-150 disabled:opacity-50";
  const optionBtn = (selected) =>
    `w-full min-h-12 px-4 py-2 flex items-center justify-between gap-3 text-left transition-colors duration-150 ${
      selected ? "bg-charcoal text-cream" : "bg-cream text-charcoal hover:bg-paper-2"
    }`;

  return (
    <div
      className="brand-v2 !bg-charcoal/50 fixed inset-0 flex items-end sm:items-center justify-center z-50 p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="swap-modal-title"
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="bg-cream border border-charcoal w-full max-w-md flex flex-col max-h-[90vh]">
        {/* Plum title bar */}
        <div className="bg-plum text-cream flex items-stretch shrink-0">
          <div className="flex-1 px-4 py-3 min-w-0">
            <h3 id="swap-modal-title" ref={headingRef} tabIndex={-1} className="font-head text-2xl outline-none">
              ขอแลกกะ
            </h3>
            <p className="text-sm text-on-plum-2">
              {format(parseISO(shiftDate), "EEEE d MMM yyyy", { locale: th })} · {plainText(shiftData.shift_name)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-w-16 px-4 border-l border-plum-3 text-base font-semibold hover:bg-plum-2 transition-colors duration-150"
          >
            ปิด
          </button>
        </div>

        {/* Step indicator */}
        <ol className="grid grid-cols-3 gap-px bg-rule border-b border-rule shrink-0" aria-label="ขั้นตอน">
          {["ประเภท", "เลือกคน", "ยืนยัน"].map((label, i) => (
            <li
              key={label}
              aria-current={step === i + 1 ? "step" : undefined}
              className={`px-2 py-2 text-center text-sm ${
                step === i + 1 ? "bg-paper-2 text-charcoal font-semibold" : "bg-cream text-neutral"
              }`}
            >
              <span className="font-num">{i + 1}</span> {label}
            </li>
          ))}
        </ol>

        <div className="p-4 overflow-y-auto custom-scrollbar flex flex-col gap-4">
          {errorMsg && (
            <p role="alert" className="px-4 py-3 border border-error text-base text-error">
              {errorMsg}
            </p>
          )}

          {/* STEP 1 */}
          {step === 1 && (
            <>
              <p className="text-sm font-semibold text-neutral">เลือกประเภทคำขอ</p>
              <div className="flex flex-col gap-px bg-rule border border-charcoal">
                <button
                  type="button"
                  onClick={() => {
                    setActionType("GIVE_AWAY");
                    setStep(2);
                  }}
                  className="w-full min-h-12 px-4 py-3 bg-cream hover:bg-paper-2 text-left transition-colors duration-150"
                >
                  <span className="block text-base font-semibold text-charcoal">ยกกะให้คนอื่น</span>
                  <span className="block text-sm text-neutral">มอบกะนี้ให้เพื่อนร่วมงาน หรือเปิดในตลาดแลกกะให้ทุกคนกดรับ</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActionType("TRADE");
                    setStep(2);
                  }}
                  className="w-full min-h-12 px-4 py-3 bg-cream hover:bg-paper-2 text-left transition-colors duration-150"
                >
                  <span className="block text-base font-semibold text-charcoal">แลกกะกับเพื่อน</span>
                  <span className="block text-sm text-neutral">สลับกะกับเพื่อนร่วมงานตำแหน่งเดียวกันที่มีกะวันนี้</span>
                </button>
              </div>
              <button type="button" onClick={onClose} className={outlineBtn}>
                ยกเลิก
              </button>
            </>
          )}

          {/* STEP 2 */}
          {step === 2 && (
            <>
              <p id="swap-target-label" className="text-sm font-semibold text-neutral">
                {actionType === "GIVE_AWAY" ? "ยกให้ใคร" : "แลกกับใคร"}
              </p>

              <div role="radiogroup" aria-labelledby="swap-target-label" className="flex flex-col gap-px bg-rule border border-rule">
                {actionType === "GIVE_AWAY" && (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selectedPeer === null}
                    onClick={() => setSelectedPeer(null)}
                    className={optionBtn(selectedPeer === null)}
                  >
                    <span className="min-w-0">
                      <span className="block text-base font-semibold">ตลาดแลกกะ (ทุกคน)</span>
                      <span className={`block text-sm ${selectedPeer === null ? "text-cream" : "text-neutral"}`}>
                        ประกาศให้เพื่อนทุกคนในแผนกกดรับได้
                      </span>
                    </span>
                    {selectedPeer === null && <span className="shrink-0 text-sm font-semibold">เลือกอยู่</span>}
                  </button>
                )}

                <p className="px-4 py-2 bg-paper-2 text-sm text-neutral">
                  เพื่อนที่ว่าง <span className="font-num">{validPeers.length}</span> คน
                </p>

                <div className="max-h-56 overflow-y-auto custom-scrollbar flex flex-col gap-px">
                  {validPeers.map((peer) => {
                    const selected = selectedPeer?.id === peer.id;
                    return (
                      <button
                        key={peer.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setSelectedPeer(peer)}
                        className={optionBtn(selected)}
                      >
                        <span className="text-base">
                          {peer.nickname ? `${peer.nickname} (${peer.name})` : peer.name}
                        </span>
                        {selected && <span className="shrink-0 text-sm font-semibold">เลือกอยู่</span>}
                      </button>
                    );
                  })}

                  {validPeers.length === 0 && (
                    <p className="px-4 py-3 bg-cream text-center text-base text-neutral">ไม่มีเพื่อนที่ตรงเงื่อนไขในวันนี้</p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <button type="button" onClick={() => setStep(1)} className={outlineBtn}>
                  ย้อนกลับ
                </button>
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  disabled={actionType === "TRADE" && !selectedPeer}
                  className={primaryBtn}
                >
                  ถัดไป
                </button>
              </div>
            </>
          )}

          {/* STEP 3 */}
          {step === 3 && (
            <>
              <dl className="border border-rule px-4 py-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                <dt className="text-sm text-neutral">ผู้ขอ</dt>
                <dd className="text-base font-semibold text-charcoal">{currentUser.nickname || currentUser.name}</dd>
                <dt className="text-sm text-neutral">ให้ใคร</dt>
                <dd className="text-base font-semibold text-charcoal">
                  {selectedPeer ? selectedPeer.nickname || selectedPeer.name : "ตลาดแลกกะ (ทุกคน)"}
                </dd>
                <dt className="text-sm text-neutral">ประเภท</dt>
                <dd className="text-base font-semibold text-plum">{typeLabel}</dd>
              </dl>

              <label htmlFor="swap-note" className="text-sm text-neutral">
                หมายเหตุ (ไม่บังคับ)
                <textarea
                  id="swap-note"
                  className="mt-1 w-full min-h-24 px-3 py-2 bg-cream border border-charcoal text-base text-charcoal"
                  rows="2"
                  placeholder="เช่น ติดธุระด่วน, สลับเพื่อเข้าเวรแทนวันพรุ่งนี้"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>

              <button
                type="button"
                onClick={() => setStep(2)}
                className="self-start min-h-12 text-base text-plum font-semibold underline underline-offset-4"
              >
                ย้อนกลับไปเลือกคน
              </button>
              <div className="grid grid-cols-2 gap-3">
                <button type="button" onClick={onClose} className={outlineBtn}>
                  ยกเลิก
                </button>
                <button type="button" onClick={handleSubmit} disabled={isLoading} className={primaryBtn}>
                  {isLoading ? "กำลังส่ง…" : "ส่งคำขอ"}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
