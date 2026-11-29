"""Find a phrase anywhere in an image ad and replace it convincingly.

Approach (word level, minimal change):
  1. OCR (RapidOCR, ONNX, no GPU) gives text lines with boxes. OCR drops spaces and splits
     phrases across lines, so lines are grouped into blocks and the phrase is matched on the
     space-free, lower-cased block text.
  2. Inside each matched line, words are found from the pixel ink (column gaps), and the
     phrase's words are mapped onto those word segments.
  3. Only words whose text actually changes are touched. The old word's text is known, so the
     font, size and weight are chosen by rendering the OLD word with every candidate font and
     picking the one whose ink box best matches the segment; colour and outline are sampled
     from the segment. The old word is erased (flat fill on a uniform background, inpainting
     otherwise) and the new word is drawn with the same settings at the same baseline.
  4. If the new word is a different width and the line's background is uniform, the words
     after it on that line are shifted so spacing stays natural (centred lines are re-centred).

Library use:  swap_text(pil_image, [{"find": "Crash Payout Service", "replace": "Crash Aid Service"}])
              -> (new_image, result dict with per-swap boxes, flags and log)
"""
import os, re, sys, glob
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

_HERE = os.path.dirname(os.path.abspath(__file__))
_ocr = None


def ocr_engine():
    global _ocr
    if _ocr is None:
        from rapidocr_onnxruntime import RapidOCR
        _ocr = RapidOCR()
    return _ocr


# ───────────────────────────── fonts ─────────────────────────────

def _font_candidates():
    """(label, path, [weight settings]) for every usable font on this machine + the bundled ones."""
    c = []
    bundled = os.path.join(_HERE, "fonts")
    for name, ws in (("Inter-VF.ttf", [400, 500, 600, 700, 800, 900]), ("Montserrat-VF.ttf", [400, 500, 600, 700, 800, 900]),
                     ("NunitoSans-VF.ttf", [400, 600, 700, 800, 900])):
        p = os.path.join(bundled, name)
        if os.path.exists(p): c.append((name, p, ws))
    for p in (os.path.join(bundled, "selawk.ttf"), os.path.join(bundled, "selawkb.ttf")):
        if os.path.exists(p): c.append((os.path.basename(p), p, [None]))
    if sys.platform.startswith("win"):
        wf = r"C:\Windows\Fonts"
        for n in ("arial.ttf", "arialbd.ttf", "ariblk.ttf", "segoeui.ttf", "segoeuib.ttf", "seguibl.ttf", "calibrib.ttf",
                  "verdanab.ttf", "tahomabd.ttf", "impact.ttf", "bahnschrift.ttf", "GOTHICB.TTF", "HelveticaNeue.ttf"):
            p = os.path.join(wf, n)
            if os.path.exists(p): c.append((n, p, [None]))
    elif sys.platform == "darwin":
        for pat in ("/System/Library/Fonts/Supplemental/Arial*.ttf", "/Library/Fonts/Arial*.ttf", "/System/Library/Fonts/Supplemental/Impact.ttf",
                    "/System/Library/Fonts/Supplemental/Verdana Bold.ttf", "/System/Library/Fonts/Supplemental/Tahoma Bold.ttf"):
            for p in glob.glob(pat): c.append((os.path.basename(p), p, [None]))
    return c


def load_font(path, size, weight=None):
    f = ImageFont.truetype(path, max(4, int(round(size))))
    if weight is not None:
        try:
            axes = f.get_variation_axes()
            vals = []
            for a in axes:
                nm = a["name"].decode() if isinstance(a["name"], bytes) else str(a["name"])
                if nm.lower().startswith("weight"): vals.append(float(np.clip(weight, a["minimum"], a["maximum"])))
                elif nm.lower().startswith("optical"): vals.append(float(np.clip(32, a["minimum"], a["maximum"])))
                elif nm.lower().startswith("width"): vals.append(float(np.clip(100, a["minimum"], a["maximum"])))
                else: vals.append(float(a["default"]))
            f.set_variation_by_axes(vals)
        except Exception:
            pass
    return f


def ink_box(font, text, stroke=0):
    """(width, height, ascent_above_baseline) of the rendered ink of `text`."""
    l, t, r, b = font.getbbox(text, anchor="ls", stroke_width=stroke)
    return r - l, b - t, -t, l


# ───────────────────────────── image analysis ─────────────────────────────

def _dominant(rgb):
    flat = rgb.reshape(-1, 3)
    q = (flat // 12).astype(np.int32)
    keys = q[:, 0] * 4096 + q[:, 1] * 64 + q[:, 2]
    k = np.bincount(keys).argmax()
    return np.median(flat[keys == k], axis=0)


def _dist(rgb, c):
    return np.sqrt(((rgb.astype(float) - np.asarray(c, float)) ** 2).sum(-1))


def line_ink_mask(rgb, box):
    """Boolean ink mask + background colour + uniform flag for a line box (x0,y0,x1,y1)."""
    x0, y0, x1, y1 = box
    crop = rgb[y0:y1, x0:x1]
    # background = dominant colour of the box's border ring (text rarely touches the box edge)
    ring = np.concatenate([crop[:2].reshape(-1, 3), crop[-2:].reshape(-1, 3), crop[:, :2].reshape(-1, 3), crop[:, -2:].reshape(-1, 3)])
    bg = _dominant(ring)
    d = _dist(crop, bg)
    ink = d > 60
    # uniform background: nearly all non-ink pixels sit close to bg (paper texture / JPEG noise allowed)
    non = d[~ink]
    uniform = len(non) > 0 and (non < 30).mean() > 0.9
    return ink, bg, uniform


def word_segments(ink, min_gap):
    """Split a line's ink mask into word segments by column gaps >= min_gap px. Returns [(x0,x1)]."""
    cols = ink.any(axis=0)
    segs, start, gap = [], None, 0
    for x, on in enumerate(cols):
        if on:
            if start is None: start = x
            gap = 0; last = x
        else:
            if start is not None:
                gap += 1
                if gap >= min_gap:
                    segs.append((start, last + 1)); start = None; gap = 0
    if start is not None: segs.append((start, last + 1))
    return segs


def word_gap(ink, lh):
    """Minimum empty-column run that separates words. Word spaces are clearly wider than the
    gaps between letters: use the largest jump in the sorted gap widths when it is distinct,
    otherwise a fraction of the line height."""
    cols = ink.any(axis=0)
    gaps, run, started = [], 0, False
    for on in cols:
        if on:
            if started and run: gaps.append(run)
            started = True; run = 0
        elif started:
            run += 1
    base = max(3, int(round(lh * 0.11)))
    if len(gaps) < 3:
        return base
    g = sorted(gaps)
    best, thr = 1.0, base
    for a, b in zip(g[:-1], g[1:]):
        if a > 0 and b / a > best and b >= base:
            best, thr = b / a, (a + b) / 2
    return int(thr) if best >= 1.6 else base


def text_style(rgb, ink, box, seg, bg):
    """Colour of the glyphs and outline (if any) inside one word segment, and the stroke width
    measured at 50% coverage (the same threshold used on rendered glyphs, so anti-aliased
    edges do not make regular text look bold)."""
    x0, y0, x1, y1 = box
    sx0, sx1 = seg
    m = ink[:, sx0:sx1]
    crop = rgb[y0:y1, x0 + sx0:x0 + sx1].astype(float)
    if m.sum() < 10:
        return (0, 0, 0), None, 0, 0.0
    import cv2
    dt = cv2.distanceTransform(m.astype(np.uint8), cv2.DIST_L2, 3)
    core = dt >= max(1.0, np.percentile(dt[m], 60))
    colors = crop[core] if core.sum() > 5 else crop[m]
    fill = tuple(int(v) for v in np.median(colors, axis=0))
    d = _dist(crop, bg)
    m50 = d > 0.5 * max(np.linalg.norm(np.asarray(fill, float) - np.asarray(bg, float)), 1.0)
    dt50 = cv2.distanceTransform(m50.astype(np.uint8), cv2.DIST_L2, 3)
    stroke_w = float(2 * np.median(dt50[m50][dt50[m50] > 0])) if m50.any() and (dt50[m50] > 0).any() else 2.0
    # outline: a ring just outside the ink whose colour differs from both the fill and the bg
    ring1 = cv2.dilate(m.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool) & ~m
    outline, ow = None, 0
    if ring1.sum() > 10:
        rc = crop[ring1]
        med = np.median(rc, axis=0)
        bg = _dominant(rgb[y0:y1, x0:x1][~ink]) if (~ink).sum() else np.array([0, 0, 0.])
        if np.linalg.norm(med - np.asarray(fill)) > 90 and np.linalg.norm(med - bg) > 60:
            # outline present: measure its width by growing the ring until the colour returns to bg
            outline = tuple(int(v) for v in med)
            prev = m.astype(np.uint8)
            for w in range(1, 8):
                grown = cv2.dilate(m.astype(np.uint8), np.ones((2 * w + 1, 2 * w + 1), np.uint8))
                ring = grown.astype(bool) & ~prev.astype(bool)
                if ring.sum() == 0: break
                if np.linalg.norm(np.median(crop[ring], axis=0) - np.asarray(outline)) > 70: break
                ow = w; prev = grown
    return fill, outline, ow, stroke_w


def match_font(old_word, seg_w, seg_h, stroke_w, outline_w):
    """Pick font/size/weight whose rendering of old_word best matches the segment's ink box."""
    best = None
    for label, path, weights in _font_candidates():
        for wt in weights:
            try:
                f0 = load_font(path, 100, wt)
                w0, h0, _, _ = ink_box(f0, old_word, outline_w)
                if h0 <= 0 or w0 <= 0: continue
                size = 100 * seg_h / h0
                f = load_font(path, size, wt)
                w, h, asc, _ = ink_box(f, old_word, outline_w)
                # width error dominates (font width + weight); stroke error separates weights
                m = f.getmask(old_word)
                arr = np.array(m, dtype=np.uint8).reshape(m.size[1], m.size[0]) > 128
                import cv2
                dt = cv2.distanceTransform(arr.astype(np.uint8), cv2.DIST_L2, 3)
                sw = float(2 * np.median(dt[arr][dt[arr] > 0])) if arr.any() and (dt[arr] > 0).any() else 1.0
                err = abs(w - seg_w) / max(seg_w, 1) * 3 + abs(h - seg_h) / max(seg_h, 1) + abs(sw - stroke_w) / max(stroke_w, 1) * 0.8
                if best is None or err < best[0]:
                    best = (err, label, path, wt, size)
            except Exception:
                continue
    return best


# ───────────────────────────── matching ─────────────────────────────

def _norm(s):
    return re.sub(r"[^a-z0-9$%]", "", s.lower())


def ocr_lines(rgb):
    res, _ = ocr_engine()(rgb[:, :, ::-1])
    lines = []
    for box, text, score in (res or []):
        xs = [p[0] for p in box]; ys = [p[1] for p in box]
        lines.append(dict(x0=int(min(xs)), y0=int(min(ys)), x1=int(max(xs)) + 1, y1=int(max(ys)) + 1, text=text, score=float(score)))
    lines.sort(key=lambda l: (l["y0"], l["x0"]))
    return lines


def group_blocks(lines):
    """Lines stacked closely with horizontal overlap form a block (a paragraph / a bubble)."""
    blocks = []
    for l in lines:
        h = l["y1"] - l["y0"]
        for b in blocks:
            last = b[-1]
            if 0 <= l["y0"] - last["y1"] < 0.9 * h and min(l["x1"], last["x1"]) - max(l["x0"], last["x0"]) > 0:
                b.append(l); break
        else:
            blocks.append([l])
    return blocks


def find_phrase(lines, phrase):
    """All occurrences: list of [(line, char_start, char_end), ...] spans over block lines."""
    target = _norm(phrase)
    hits = []
    for block in group_blocks(lines):
        norm_lines = [_norm(l["text"]) for l in block]
        joined = "".join(norm_lines)
        start = 0
        while True:
            i = joined.find(target, start)
            if i == -1: break
            j = i + len(target); span = []; pos = 0
            for l, nl in zip(block, norm_lines):
                a, b = pos, pos + len(nl)
                if b > i and a < j and nl:
                    span.append((l, max(i, a) - a, min(j, b) - a, len(nl)))
                pos = b
            hits.append(span); start = j
    return hits


def _split_words(s):
    return [w for w in re.split(r"\s+", s.strip()) if w]


def _is_centered(line, lines, W):
    """A line is centred if its block-mates share its centre but not its left edge, or, alone,
    it sits centred on the image with a real margin on both sides."""
    cx = (line["x0"] + line["x1"]) / 2
    mates = [m for m in lines if m is not line and abs(m["y0"] - line["y0"]) < 3 * (line["y1"] - line["y0"]) and m is not line]
    near = [m for m in mates if abs((m["x0"] + m["x1"]) / 2 - cx) < 0.02 * W]
    if near and any(abs(m["x0"] - line["x0"]) > 0.03 * W for m in near):
        return True
    if any(abs(m["x0"] - line["x0"]) < 0.01 * W for m in mates):
        return False
    return abs(cx - W / 2) < 0.02 * W and line["x0"] > 0.08 * W


# ───────────────────────────── the swap ─────────────────────────────

def swap_text(im, swaps, log=None, flags=None):
    """Apply [{find, replace}] to a PIL image. Returns (image, info)."""
    import cv2
    log = log if log is not None else []
    flags = flags if flags is not None else []
    rgb = np.array(im.convert("RGB"))
    H, W = rgb.shape[:2]
    lines = ocr_lines(rgb)
    info = {"swaps": [], "lines_ocr": len(lines)}
    out = rgb.copy()

    for sw in swaps:
        find, repl = (sw.get("find") or "").strip(), (sw.get("replace") or "").strip()
        if not find: continue
        hits = find_phrase(lines, find)
        if not hits:
            log.append(f'text swap: "{find}" not found'); continue
        old_words, new_words = _split_words(find), _split_words(repl)
        for span in hits:
            # ----- map the phrase's words onto pixel word segments, line by line -----
            per_line = []   # (line, [seg,...] for the matched words, [old word texts], all segs, ink, bg, uniform)
            ok = True
            for (l, cs, ce, nlen) in span:
                box = (max(0, l["x0"] - 4), max(0, l["y0"] - 4), min(W, l["x1"] + 4), min(H, l["y1"] + 4))
                ink, bg, uniform = line_ink_mask(out, box)
                lh = box[3] - box[1]
                segs = word_segments(ink, word_gap(ink, lh))
                if not segs: ok = False; break
                # which segments hold chars cs..ce of this line's (space-free) text: proportional by width
                tot = sum(s1 - s0 for s0, s1 in segs)
                # distribute the line's chars over segments by pixel width
                bounds, acc = [], 0
                for s0, s1 in segs:
                    acc += (s1 - s0) / tot * nlen; bounds.append(acc)
                first = next((k for k, b in enumerate(bounds) if b > cs + 0.35), len(segs) - 1)
                last = next((k for k, b in enumerate(bounds) if b >= ce - 0.35), len(segs) - 1)
                matched = segs[first:last + 1]
                per_line.append(dict(line=l, box=box, segs=segs, first=first, last=last, matched=matched, ink=ink, bg=bg, uniform=uniform))
            if not ok:
                flags.append("swap_unlocated"); log.append(f'text swap: "{find}" found by OCR but words could not be located'); continue
            total_segs = sum(len(p["matched"]) for p in per_line)
            if total_segs != len(old_words):
                # OCR/segment mismatch: re-render the whole matched run per line as one chunk
                flags.append("swap_rerender_run")
            # assign old/new words to lines: keep the original per-line word counts, new words fill in order
            k = 0; line_old, line_new = [], []
            for p in per_line:
                n = len(p["matched"]) if total_segs == len(old_words) else max(1, round(len(old_words) * len(p["matched"]) / max(total_segs, 1)))
                line_old.append(old_words[k:k + n]); k += n
            k = 0
            for i, ow in enumerate(line_old):
                share = len(ow) if i < len(line_old) - 1 else len(new_words) - k
                if len(line_old) == len(new_words) and False: pass
                line_new.append(new_words[k:k + share]); k += share
            # ----- apply per line -----
            for p, ow, nw in zip(per_line, line_old, line_new):
                l, box, ink, bg, uniform = p["line"], p["box"], p["ink"], p["bg"], p["uniform"]
                bx0, by0, bx1, by1 = box
                segs, first, last = p["segs"], p["first"], p["last"]
                whole = total_segs != len(old_words) or len(ow) != len(nw)
                if whole:
                    units = [(segs[first][0], segs[last][1], " ".join(ow), " ".join(nw))]
                else:
                    units = [(s[0], s[1], o, n) for s, o, n in zip(p["matched"], ow, nw)]
                shift_total = 0
                for (s0, s1, old_t, new_t) in units:
                    if old_t.lower() == new_t.lower():
                        continue
                    # style + font from the OLD word
                    seg_ink = ink[:, s0:s1]
                    rows = np.where(seg_ink.any(axis=1))[0]
                    if len(rows) == 0: continue
                    iy0, iy1 = rows[0], rows[-1] + 1
                    fill, outline, ow_px, stroke_w = text_style(out, ink, box, (s0, s1), bg)
                    seg_w, seg_h = s1 - s0, iy1 - iy0
                    best = match_font(old_t, seg_w, seg_h, stroke_w, ow_px)
                    if not best:
                        flags.append("swap_no_font"); continue
                    _, label, path, wt, size = best
                    font = load_font(path, size, wt)
                    w_old, h_old, asc_old, l_old = ink_box(font, old_t, ow_px)
                    w_new, h_new, asc_new, l_new = ink_box(font, new_t, ow_px)
                    # baseline of the old word in image coords: ink top + ascent of the rendered old word
                    baseline = by0 + iy0 + asc_old
                    # erase the old word (+ outline margin)
                    pad = ow_px + 2
                    ex0, ex1 = max(bx0, bx0 + s0 - pad), min(bx1, bx0 + s1 + pad)
                    ey0, ey1 = max(by0, by0 + iy0 - pad), min(by1, by0 + iy1 + pad)
                    if uniform:
                        out[ey0:ey1, ex0:ex1] = np.asarray(bg, np.uint8)
                    else:
                        m = np.zeros((H, W), np.uint8)
                        m[ey0:ey1, ex0:ex1] = cv2.dilate(ink[iy0 - (by0 - by0):iy1, s0:s1].astype(np.uint8), np.ones((2 * pad + 1, 2 * pad + 1), np.uint8))[:ey1 - ey0, :ex1 - ex0] * 255 if False else 255
                        out = cv2.inpaint(out, m, 3, cv2.INPAINT_TELEA)
                    # draw the new word at the same left edge and baseline
                    layer = Image.fromarray(out)
                    d = ImageDraw.Draw(layer)
                    x = bx0 + s0 - l_new + shift_total
                    kw = dict(stroke_width=ow_px, stroke_fill=outline) if outline and ow_px else {}
                    d.text((x, baseline), new_t, font=font, fill=fill, anchor="ls", **kw)
                    out = np.array(layer)
                    diff = w_new - seg_w          # new ink width vs the old word's measured ink width
                    # words after this one on the same line move with the width change (uniform bg only)
                    if diff != 0 and uniform:
                        tail_x0 = bx0 + s1 + 1
                        tail = out[by0:by1, tail_x0:bx1].copy()
                        if tail.shape[1] > 0 and (ink[:, s1 + 1:].any()):
                            out[by0:by1, tail_x0:bx1] = np.asarray(bg, np.uint8)
                            nx0 = tail_x0 + diff + shift_total
                            nx0 = max(bx0, nx0); width = min(tail.shape[1], W - nx0)
                            out[by0:by1, nx0:nx0 + width] = tail[:, :width]
                        shift_total += diff
                    elif diff != 0:
                        flags.append("swap_check_spacing")
                    info["swaps"].append(dict(find=find, replace=repl, old=old_t, new=new_t, box=[int(bx0 + s0), int(by0 + iy0), int(bx0 + s1), int(by0 + iy1)],
                                              font=f"{label} {wt or ''} {size:.0f}px".strip(), fill=list(fill), outline=list(outline) if outline else None, uniform_bg=bool(uniform)))
                    log.append(f'text swap: "{old_t}" -> "{new_t}" at x{bx0 + s0}-{bx0 + s1} y{by0 + iy0}-{by0 + iy1} ({label} {wt or ""} {size:.0f}px, fill {fill}{", outline " + str(outline) if outline else ""}{", photo bg" if not uniform else ""})')
                # centred lines: a narrower line is slid right by half the change so it stays centred
                if shift_total and uniform and _is_centered(l, lines, W):
                    half = int(round(-shift_total / 2))
                    if half:
                        strip = out[by0:by1, bx0:bx1].copy()
                        out[by0:by1, bx0:bx1] = np.asarray(bg, np.uint8)
                        nx0 = max(0, bx0 + half); width = min(strip.shape[1], W - nx0)
                        out[by0:by1, nx0:nx0 + width] = strip[:, :width]
                        log.append(f"text swap: line re-centred by {half}px")
    if info["swaps"]:
        flags.append("text_swapped")
    return Image.fromarray(out), info


if __name__ == "__main__":
    import argparse, json
    ap = argparse.ArgumentParser()
    ap.add_argument("image"); ap.add_argument("--find", required=True); ap.add_argument("--replace", required=True); ap.add_argument("--out", required=True)
    a = ap.parse_args()
    log, flags = [], []
    im, info = swap_text(Image.open(a.image), [{"find": a.find, "replace": a.replace}], log, flags)
    im.save(a.out)
    print("\n".join(log)); print("flags:", flags); print(json.dumps(info, indent=1)[:1500])
