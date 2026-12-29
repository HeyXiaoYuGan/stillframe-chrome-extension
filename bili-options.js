// Shared by the popup, pinned panel and the in-page Bilibili dialog.
globalThis.createBiliOptions = function ({ inputs, audioQuality, status, request, refresh }) {
  const labels = ["音频", "SRT 字幕", "ASS 字幕", "封面", "XML 弹幕"];
  const keys = ["Audio", "Srt", "Ass", "Cover", "Danmaku"];
  const preferred = inputs.map(input => input.checked);
  const cache = new Map();
  let currentCid = 0;
  let selection = "";
  let generation = 0;
  let timer;
  let pending = false;
  inputs.forEach((input, index) => input.addEventListener("change", () => {
    if (!input.disabled) preferred[index] = input.checked;
  }));

  function render(cids) {
    const notes = [];
    const rows = cids.map(cid => cache.get(cid));
    inputs.forEach((input, index) => {
      const values = rows.map(row => row?.[keys[index]]);
      const count = values.filter(value => value === true).length;
      const unknown = values.filter(value => value == null).length;
      input.disabled = pending || count === 0;
      input.checked = !input.disabled && preferred[index];
      const reason = pending ? "正在检测" : count === rows.length ? "" :
        count ? count + "/" + rows.length + " 可用" : unknown ? "暂时无法确认" :
        index === 0 ? "无可选独立音轨" : "不可用";
      input.parentElement.title = reason;
      input.setAttribute("aria-label", [labels[index], reason].filter(Boolean).join("，"));
      if (reason && !pending && index !== 2) {
        notes.push(index === 0 && !count && !unknown ? reason : (index === 1 ? "字幕" : labels[index]) + " " + reason);
      }
    });
    audioQuality.disabled = inputs[0].disabled || audioQuality.dataset?.unavailable === "true" ||
      audioQuality.options.length === 0;
    status.textContent = pending ? "正在检测音轨、字幕、封面和弹幕…" : notes.join(" · ");
    status.hidden = !status.textContent;
  }

  return {
    get pending() { return pending; },
    reset(list, url) {
      generation++;
      clearTimeout(timer);
      selection = "";
      cache.clear();
      const parts = list.parts || [];
      const page = Number(new URL(url).searchParams.get("p")) || 1;
      currentCid = (list.kind === "season"
        ? parts.find(part => part.cid === list.currentCid) || parts.find(part => part.bvid === list.bvid)
        : parts.find(part => part.page === page))?.cid || parts[0]?.cid || 0;
      pending = false;
    },
    update(selected) {
      const cids = selected.length ? selected : currentCid ? [currentCid] : [];
      const key = cids.join(",");
      if (selection === key) return;
      selection = key;
      const token = ++generation;
      clearTimeout(timer);
      const missing = cids.filter(cid => !cache.has(cid));
      pending = missing.length > 0;
      render(cids);
      if (!pending) return;
      timer = setTimeout(async () => {
        let rows;
        let deadline;
        try {
          rows = await Promise.race([
            request(missing),
            new Promise(resolve => { deadline = setTimeout(resolve, 12000 + 800 * missing.length); }),
          ]);
        } catch {
          // An unavailable API is distinct from a confirmed empty subtitle list.
        } finally {
          clearTimeout(deadline);
        }
        if (token !== generation) return;
        for (const row of rows || []) cache.set(row.cid, row);
        pending = false;
        render(cids);
        refresh();
      }, 120);
    },
    disabledSettings() {
      return keys.filter((_, index) => inputs[index].disabled).map(key => "biliDownload" + key);
    },
  };
};
