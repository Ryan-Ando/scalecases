"""Replace the burned-in disclaimer at the top or bottom of a video ad.

Steps per video:
  1. Decode a downscaled top and bottom strip of every frame and detect which frames contain
     small bright text (thin bright strokes). Gives exact start/end frames per region; there
     may be several ranges (e.g. one at the start and another at the end).
  2. For EACH range, pull a few full-res frames, locate the text band, reject anything that is
     not a disclaimer (captions, story text, UI), and decide the hiding method: solid fill if
     the background behind the text is flat (whole frame width, or a solid card), otherwise a
     hard-edged frosted rounded box (default) or a soft feathered blur. The frosted box erases
     the old text with two median passes, then a light blur and a slight tint.
  3. Render the new disclaimer sized to that range's old band and composite it only on that
     range's frames. All ranges go through one ffmpeg pass. Audio is copied.

Library use:   run_video(src, text, out_path, opts) -> result dict
CLI use:       python disclaimer_video.py "ad.mp4" --text-file t.txt --out "out.mp4"
"""
import argparse, os, subprocess, sys, tempfile, json
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
import disclaimer_image as img

STRIP_FRAC = 0.22        # fraction of the frame height scanned at each edge
STRIP_W = 480            # downscaled width used for frame-by-frame presence detection


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height,r_frame_rate,nb_frames", "-show_entries", "format=duration",
                          "-of", "json", path], capture_output=True, text=True, check=True).stdout
    j = json.loads(out); s = j["streams"][0]
    num, den = s["r_frame_rate"].split("/")
    fps = float(num) / float(den)
    return int(s["width"]), int(s["height"]), fps, int(s.get("nb_frames") or round(float(j["format"]["duration"]) * fps))


def decode_strip(path, W, H, region="bottom"):
    sh = int(H * STRIP_FRAC); y = H - sh if region == "bottom" else 0
    h = int(round(sh * STRIP_W / W))
    cmd = ["ffmpeg", "-v", "error", "-i", path, "-vf", f"crop={W}:{sh}:0:{y},scale={STRIP_W}:{h}",
           "-f", "rawvideo", "-pix_fmt", "gray", "-"]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    n = len(raw) // (h * STRIP_W)
    return np.frombuffer(raw, np.uint8)[: n * h * STRIP_W].reshape(n, h, STRIP_W)


def thin_bright_score(strip):
    im = Image.fromarray(strip)
    mn = np.array(im.filter(ImageFilter.MinFilter(5)), dtype=int)
    return int(((strip > 200) & ((strip.astype(int) - mn) > 100)).sum())


def presence_ranges(scores, rel=0.35, min_len=5, max_gap=12):
    nz = scores[scores > 0]
    if len(nz) == 0:
        return []
    thr = float(np.percentile(nz, 90)) * rel
    on = scores >= thr
    ranges, start = [], None
    for i, v in enumerate(on):
        if v and start is None: start = i
        if not v and start is not None:
            ranges.append((start, i - 1)); start = None
    if start is not None: ranges.append((start, len(on) - 1))
    merged = []
    for a, b in ranges:
        if merged and a - merged[-1][1] - 1 <= max_gap:
            merged[-1] = (merged[-1][0], b)
        else:
            merged.append((a, b))
    return [(a, b) for a, b in merged if b - a + 1 >= min_len]


def grab_frame(path, n, W, H):
    cmd = ["ffmpeg", "-v", "error", "-i", path, "-vf", f"select=eq(n\\,{n})", "-frames:v", "1",
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(H, W, 3)


def text_runs(gray, y0, y1):
    g = gray[y0:y1 + 1].astype(int); k = 5; p = k // 2
    gp = np.pad(g, ((0, 0), (p, p)), mode="edge")
    win = np.lib.stride_tricks.sliding_window_view(gp, k, axis=1)
    mn, mx = win.min(axis=2), win.max(axis=2)
    sc = (((g > 170) & (g - mn > 90)) | ((g < 90) & (mx - g > 90))).sum(axis=1)
    threshold = max(12, int(gray.shape[1] * 0.012))
    peak = np.percentile(sc, 95)
    if peak > gray.shape[1] * 0.25:
        threshold = max(threshold, peak * 0.14)
    rows = np.where(sc >= threshold)[0]
    if len(rows) == 0:
        return []
    runs, s = [], rows[0]
    for a, b in zip(rows[:-1], rows[1:]):
        if b - a > 1:
            runs.append(a - s + 1); s = b
    runs.append(rows[-1] - s + 1)
    return runs


def analyze_range(path, a, b, W, H, style, frost, region="bottom", strict=True, band_scale=1.0, protect=False, paragraph=False):
    """Sample full-res frames across one presence range; return band geometry and method,
    or a string reason when the text is not a disclaimer, or None when no band was found."""
    samples = sorted(set(int(round(a + (b - a) * t)) for t in (0.1, 0.35, 0.6, 0.9)))
    bands, methods, bgs, xs, texts, grays, runs, frames = [], [], [], [], [], [], [], []
    for n in samples:
        fr = grab_frame(path, n, W, H)
        gray = np.array(Image.fromarray(fr).convert("L"))
        if region == "top":
            band = img.find_disclaimer_band(gray[::-1], protect)
            if band is not None:
                band = (H - 1 - band[1], H - 1 - band[0])
        else:
            band = img.find_disclaimer_band(gray, protect)
        if band is None: continue
        rr = text_runs(gray, band[0], band[1])
        # a sampled frame that shows a caption instead of the disclaimer (few, big lines) must not
        # widen the band: the range may outlast the disclaimer and run into a caption below it
        real = [x for x in rr if x >= 3]      # 1-2 px runs are stray edges, not text lines
        if strict and (len(real) < 4 or (real and float(np.median(real)) > 0.016 * H)):
            continue
        if paragraph and (len(real) < 5 or max(real) > 0.018 * H):
            return "no consistent paragraph of fine print"
        runs.append(rr)
        y0, y1 = band
        pad = max(4, int(H * 0.004)); y0 = max(0, y0 - pad); y1 = min(H - 1, y1 + pad)
        m, bg, tc, (x0, x1), _ = img.analyze(fr, y0, y1)
        bands.append((y0, y1)); methods.append(m); bgs.append(bg); xs.append((x0, x1)); texts.append(tc)
        grays.append(gray); frames.append(fr)
    if strict and len(bands) != len(samples):
        return "inconsistent small print across the sampled frames"
    if not bands:
        return "caption (no sampled frame shows a block of small text)" if strict else None
    # band = the frames that agree with the median; an outlier (a frame where the layout differs)
    # is dropped rather than unioned, which is what blew the band up to caption size
    my0 = float(np.median([b[0] for b in bands])); my1 = float(np.median([b[1] for b in bands]))
    keep = [i for i, (b0, b1) in enumerate(bands) if min(b1, my1) - max(b0, my0) >= 0.5 * (my1 - my0)]
    if keep and len(keep) < len(bands):
        bands = [bands[i] for i in keep]; methods = [methods[i] for i in keep]; bgs = [bgs[i] for i in keep]
        xs = [xs[i] for i in keep]; texts = [texts[i] for i in keep]; grays = [grays[i] for i in keep]
        frames = [frames[i] for i in keep]; runs = [runs[i] for i in keep]
    y0 = min(bb[0] for bb in bands); y1 = max(bb[1] for bb in bands)
    if strict:
        if region == "bottom" and y1 < 0.93 * H:
            return "caption (not at the bottom edge)"
        if region == "top" and y0 > 0.07 * H:
            return "caption (not at the top edge)"
        nlines = int(np.median([len(r) for r in runs]))
        glyph = float(np.median([np.median(r) for r in runs if r]))
        if nlines < 4 or glyph > 0.016 * H:
            return f"caption ({nlines} lines, glyph height {glyph / H * 100:.1f}% of frame)"
    band_scale = min(1.0, band_scale)
    if region == "bottom":
        y0 = max(y0, img.footer_limit(H, protect))
    if band_scale != 1.0:
        if region == "bottom":
            y0 = max(0, y1 - int((y1 - y0) * band_scale))
        else:
            y1 = min(H - 1, y0 + int((y1 - y0) * band_scale))
    x0 = min(x[0] for x in xs); x1 = max(x[1] for x in xs)
    solid = all(m == "solid" for m in methods) and all(img.color_dist(np.array(bg), bgs[0]) < 20 for bg in bgs)
    sx0, sx1 = 0, W - 1
    card = False
    if not solid:
        cols = []
        for g in grays:
            gb = g[y0:y1 + 1].astype(int); k = 5; p = 2
            gp = np.pad(gb, ((0, 0), (p, p)), mode="edge")
            win = np.lib.stride_tricks.sliding_window_view(gp, k, axis=1)
            thin = ((gb > 170) & (gb - win.min(axis=2) > 90)) | ((gb < 90) & (win.max(axis=2) - gb > 90))
            c = np.where(thin.sum(axis=0) >= 2)[0]
            if len(c): cols.append((int(np.percentile(c, 1)), int(np.percentile(c, 99))))
        if cols:
            tx0 = min(c[0] for c in cols); tx1 = max(c[1] for c in cols)
            m_ = int(W * 0.015)
            cx0, cx1 = max(0, tx0 - m_), min(W - 1, tx1 + m_)
            res = [img.analyze(fr[:, cx0:cx1 + 1], y0, y1) for fr in frames]
            if all(r_[0] == "solid" for r_ in res) and all(img.color_dist(np.array(r_[1]), res[0][1]) < 20 for r_ in res):
                solid = True; card = True
                bgs = [r_[1] for r_ in res]; texts = [r_[2] for r_ in res]
                sx0, sx1 = cx0, cx1
                x0, x1 = tx0, tx1
    method = "solid" if solid else "blur"
    bg = bgs[0]
    band_luma = float(np.mean([g[y0:y1 + 1].mean() for g in grays]))
    if solid:
        text_color, stroke = texts[0], 0
    elif style == "frost":
        panel_luma = band_luma * (1 - abs(frost)) + (255 * frost if frost > 0 else 0)
        text_color, stroke = ((28, 28, 30), 0) if panel_luma > 140 else ((255, 255, 255), max(1, int(H * 0.0012)))
    else:
        text_color, stroke = (255, 255, 255), max(1, int(H * 0.001))
    return dict(y0=int(y0), y1=int(y1), x0=int(x0), x1=int(x1), method=method, bg=bg, text_color=text_color,
                stroke=stroke, methods=methods, region=region, sx0=int(sx0), sx1=int(sx1), card=card,
                band_luma=band_luma)


def render_text(text, W, H, r, font_path, log=None, flags=None):
    y0, y1, x0, x1 = r["y0"], r["y1"], r["x0"], r["x1"]
    pad = max(4, int(H * 0.004))
    got = img.fit_in_band(text, font_path, W, H, y0, y1, x0, x1)
    if got is None:
        return None
    fit, tx0, tx1 = got
    if (tx0, tx1) != (max(int(W * 0.015), x0), min(W - int(W * 0.015), x1)): r["x0"], r["x1"] = tx0, tx1
    if r.get("method") == "solid" and r.get("card"):
        r["sx0"], r["sx1"] = min(r["sx0"], tx0 - 10), max(r["sx1"], tx1 + 10)
    max_h = (y1 - y0 + 1) - 2 * pad
    size, font, lines, lh = fit
    ov = Image.new("RGBA", (W, H), (0, 0, 0, 0)); d = ImageDraw.Draw(ov)
    y = y0 + pad + (max_h - lh * len(lines)) // 2; cx = (tx0 + tx1) / 2
    stroke, tc = r["stroke"], r["text_color"]
    for ln in lines:
        kw = dict(stroke_width=stroke, stroke_fill=(0, 0, 0)) if stroke else {}
        d.text((cx - font.getlength(ln) / 2, y), ln, font=font, fill=tc, **kw); y += lh
    return ov, size, len(lines)


def detect_ranges(path, W, H, regions=("bottom", "top"), keep_strips=None):
    found = []
    for region in regions:
        strips = decode_strip(path, W, H, region)
        if keep_strips is not None: keep_strips[region] = strips
        scores = np.array([thin_bright_score(s) for s in strips])
        found += [dict(region=region, a=int(a), b=int(b)) for a, b in presence_ranges(scores)]
    return found


def trim_range(strips, region, a, b, y0, y1, W, H, rel=0.35):
    """Shrink frames a..b to those where the disclaimer BAND itself holds small bright text.
    The presence scan looks at the whole edge strip, so a caption that appears right after the
    disclaimer (or overlaps its last frames) keeps the range alive past the disclaimer's end."""
    sh = int(H * STRIP_FRAC); top = H - sh if region == "bottom" else 0
    scale = strips.shape[2] / W
    r0 = int(max(0, (y0 - top) * scale)); r1 = int(min(strips.shape[1], (y1 + 1 - top) * scale))
    if r1 - r0 < 3:
        return a, b
    sc = np.array([thin_bright_score(strips[n][r0:r1]) for n in range(a, b + 1)])
    if sc.max() <= 0:
        return a, b
    thr = float(np.percentile(sc[sc > 0], 90)) * rel
    on = np.where(sc >= thr)[0]
    if len(on) == 0:
        return a, b
    return a + int(on[0]), a + int(on[-1])


def run_video(path, text, out_path, opts=None):
    """Process one video. Returns a result dict; raises ValueError when nothing can be done."""
    opts = opts or {}
    force = opts.get("method", "auto") or "auto"       # auto | solid | frost | soft
    style = "soft" if force == "soft" else "frost"
    frost = float(opts.get("frost", -0.15) if opts.get("frost") is not None else -0.15)
    blur_sigma = opts.get("blur_sigma")
    blur_sigma = float(blur_sigma) if blur_sigma not in (None, "", 0) else None
    band_scale = float(opts.get("band_scale", 1.0) or 1.0)
    font_path = img.FONT_BOLD if opts.get("bold") else img.FONT_REG
    region_opt = opts.get("region", "auto") or "auto"
    manual = opts.get("ranges") or []
    protect = opts.get("protect_copy", False)
    insert_opening = opts.get("insert_opening", True) and not protect and region_opt != "top"
    opening_seconds = float(opts.get("opening_seconds", 5) or 5)
    log, flags = [], []
    if protect:
        flags.append("copy_protected")
    if opts.get("swaps"):
        flags.append("swap_video_unsupported")
        log.append("text swaps are not applied to video yet; only the disclaimer was replaced")

    name = os.path.basename(path)
    W, H, fps, nframes = probe(path)
    strips_by_region = {}
    if manual:
        ranges = [dict(region=r.get("region", "bottom"), a=int(r["a"]), b=int(r["b"])) for r in manual]
        flags.append("manual_ranges")
        log.append("using manually specified ranges")
    else:
        regions = ("bottom",) if region_opt == "auto" else (region_opt,)
        strips_by_region = {}
        ranges = detect_ranges(path, W, H, regions, keep_strips=strips_by_region)
    log.append(f"{W}x{H} {fps:g}fps {nframes} frames; text detected: "
               + (", ".join(f"{r['region']} {r['a']}-{r['b']} ({r['a']/fps:.2f}s-{(r['b']+1)/fps:.2f}s)" for r in ranges) or "none"))

    tmp = tempfile.mkdtemp(prefix="vdisc_")
    inputs = ["-i", path]
    stages = []
    state = {"cur": "[0:v]", "vi": 0, "nxt": 1}
    accepted, rejected = [], []

    def emit(r, region, a, b, method, ri, inserted=False):
        """Append the filter stages that hide the old text (or frost a fresh panel) and draw
        the new text on frames a..b. Returns False if the text does not fit."""
        rt = render_text(text, W, H, r, font_path, log, flags)
        if rt is None:
            rejected.append(dict(region=region, a=a, b=b, reason="could not fit the text into the band")); return False
        ov, size, nlines = rt
        y0, y1, x0, x1 = r["y0"], r["y1"], r["x0"], r["x1"]
        enable = f"between(n\\,{a}\\,{b})"
        ov_path = os.path.join(tmp, f"text{ri}.png"); ov.save(ov_path)
        inputs.extend(["-i", ov_path]); ov_idx = state["nxt"]; state["nxt"] += 1
        cur, vi = state["cur"], state["vi"]
        sig = None
        if method == "solid":
            hexbg = "0x%02x%02x%02x" % tuple(r["bg"])
            sx0, sx1 = r["sx0"], r["sx1"]
            stages.append(f"{cur}drawbox=x={sx0}:y={y0}:w={sx1 - sx0 + 1}:h={y1 - y0 + 1}:color={hexbg}:t=fill:"
                          f"enable='{enable}'[v{vi + 1}]")
        elif style == "frost":
            fr_ = r.get("frost", frost)          # per-range tint override (inserted panels)
            sig = blur_sigma if blur_sigma is not None else round(H * 0.0016, 1)
            med_r = int(np.clip(H * 0.004, 7, 14))
            bx0 = max(0, x0 - int(W * 0.012)); bx1 = min(W - 1, x1 + int(W * 0.012))
            radius = int(W * 0.025)
            if region == "bottom":
                by0 = y0 - (y0 % 2); by1 = min(H - 1, y1 + 2); sh = H - by0
                box = (bx0, 0, bx1, by1 - by0 + radius)
            else:
                by0 = 0; by1 = min(H - 1, y1 + 2); by1 += (by1 + 1) % 2; sh = by1 + 1
                box = (bx0, max(0, y0 - 2) - radius, bx1, by1)
            mask = Image.new("L", (W, sh), 0)
            ImageDraw.Draw(mask).rounded_rectangle(box, radius=radius, fill=255)
            mask_path = os.path.join(tmp, f"mask{ri}.png"); mask.save(mask_path)
            inputs.extend(["-i", mask_path]); mk_idx = state["nxt"]; state["nxt"] += 1
            k = 1 - abs(fr_); off = 255 * fr_ if fr_ > 0 else 0
            lut = (f"lutrgb=r='val*{k:.3f}+{off:.1f}':g='val*{k:.3f}+{off:.1f}'"
                   f":b='val*{k:.3f}+{off:.1f}'")
            stages.append(
                f"{cur}split[a{ri}][b{ri}];"
                f"[b{ri}]crop={W}:{sh}:0:{by0},median=radius={med_r},median=radius={med_r},"
                f"gblur=sigma={sig}:steps=2,format=rgb24,{lut}[bl{ri}];"
                f"[bl{ri}][{mk_idx}:v]alphamerge[blm{ri}];"
                f"[a{ri}][blm{ri}]overlay=0:{by0}:enable='{enable}'[v{vi + 1}]")
        else:
            sig = blur_sigma if blur_sigma is not None else float(np.clip((y1 - y0 + 1) / 10, 25, 35))
            feather = max(4, int(H * 0.003))
            mask = Image.new("L", (W, H), 0)
            rect = ((-100, y0 - 2 * feather, W + 100, H + 100) if region == "bottom"
                    else (-100, -100, W + 100, y1 + 2 * feather))
            ImageDraw.Draw(mask).rectangle(rect, fill=255)
            mask = mask.filter(ImageFilter.GaussianBlur(feather))
            if region == "bottom":
                mask.paste(0, (0, 0, W, y0))
            mask_path = os.path.join(tmp, f"mask{ri}.png"); mask.save(mask_path)
            inputs.extend(["-i", mask_path]); mk_idx = state["nxt"]; state["nxt"] += 1
            stages.append(
                f"{cur}split[a{ri}][b{ri}];[b{ri}]gblur=sigma={sig}:steps=2[bl{ri}];"
                f"[bl{ri}][{mk_idx}:v]alphamerge[blm{ri}];"
                f"[a{ri}][blm{ri}]overlay=0:0:enable='{enable}'[v{vi + 1}]")
        vi += 1; cur = f"[v{vi}]"
        stages.append(f"{cur}[{ov_idx}:v]overlay=0:0:enable='{enable}'[v{vi + 1}]")
        vi += 1; cur = f"[v{vi}]"
        state["cur"], state["vi"] = cur, vi
        shown = method if method == "solid" else style
        if len(set(r["methods"])) > 1: flags.append("samples_disagree")
        if r["card"]: flags.append("card_solid")
        if region == "top": flags.append("top_region")
        accepted.append(dict(region=region, a=a, b=b, band=[y0, y1], x=[x0, x1], method=shown,
                             sigma=sig, font_px=size, lines=nlines, samples=r["methods"],
                             card=r["card"], bg=[int(v) for v in r["bg"]], inserted=inserted))
        log.append(("inserted " if inserted else "range ") + f"{region} {a}-{b}: band y{y0}-{y1} {shown}"
                   + (f" sigma={sig:g}" if sig else "") + f" font={size}px lines={nlines}"
                   + (f"; samples {r['methods']}" if r["methods"] else ""))
        return True

    for ri, rg in enumerate(ranges):
        region, a, b = rg["region"], rg["a"], rg["b"]
        r = analyze_range(path, a, b, W, H, style, frost, region, strict=not manual, band_scale=band_scale, protect=protect)
        if isinstance(r, str) and protect and not manual and region == "bottom":
            # A full paragraph can extend past 10%. Require dense small type
            # and agreement across all samples before accepting the outer eighth.
            candidate = analyze_range(path, a, b, W, H, style, frost, region,
                                      strict=True, band_scale=band_scale, protect=False, paragraph=True)
            if isinstance(candidate, dict):
                r = candidate
                flags.append("verified_paragraph")
        if r is None:
            rejected.append(dict(region=region, a=a, b=b, reason="could not locate a text band"))
            flags.append("range_unlocated"); continue
        if isinstance(r, str):
            rejected.append(dict(region=region, a=a, b=b, reason=r)); continue
        if not manual and region in strips_by_region:
            ta, tb = trim_range(strips_by_region[region], region, a, b, r["y0"], r["y1"], W, H)
            if (ta, tb) != (a, b):
                log.append(f"range {region} {a}-{b}: trimmed to {ta}-{tb} (frames outside hold other text, e.g. a caption)")
                a, b = ta, tb
        if not manual:
            # A short caption can fall between full-resolution samples. Check the
            # actual overlay area in every decoded frame before applying a range.
            strip = strips_by_region[region]
            scale = strip.shape[2] / W
            offset = H - int(H * STRIP_FRAC) if region == "bottom" else 0
            start = max(0, int((r["y0"] - offset) * scale) - 2)
            end = min(strip.shape[1] - 1, int((r["y1"] - offset) * scale) + 2)
            if any(max(text_runs(frame, start, end), default=0) > max(8, H * scale * 0.024)
                   for frame in strip[a:b + 1]):
                rejected.append(dict(region=region, a=a, b=b, reason="possible large caption inside range"))
                continue
        method = r["method"]
        if force == "solid" and method != "solid":
            method = "solid"; flags.append("forced_method"); r["stroke"] = 0
            log.append(f"range {a}-{b}: method forced to solid (bg {r['bg']})")
        elif force in ("frost", "soft") and method == "solid":
            method = "blur"; flags.append("forced_method")
            panel_luma = r["band_luma"] * (1 - abs(frost)) + (255 * frost if frost > 0 else 0)
            r["text_color"], r["stroke"] = ((28, 28, 30), 0) if (style == "frost" and panel_luma > 140) else ((255, 255, 255), max(1, int(H * 0.0012)))
            log.append(f"range {a}-{b}: method forced to {style}")
        emit(r, region, a, b, method, ri)

    # No disclaimer on screen during the opening seconds -> add one at the bottom (a fresh
    # frosted panel over the footage), sized like a typical burned-in disclaimer band.
    open_frames = int(round(opening_seconds * fps))
    if rejected:
        flags.append("check_skipped")
    if insert_opening and not manual and not any(rg["a"] < open_frames for rg in ranges):
        opening = strips_by_region["bottom"][:open_frames]
        # Check every opening frame, including dark captions missed by bright-only detection.
        height = int(np.ceil(H * 0.125 * STRIP_W / W))
        if not len(opening) or any(text_runs(frame, max(0, len(frame)-height), len(frame)-1)
                                   for frame in opening):
            flags.append("check_skipped")
            log.append("Opening contains possible ad copy. No panel inserted.")
            insert_opening = False
    else:
        insert_opening = False
    if insert_opening:
        a, b = 0, min(nframes - 1, open_frames - 1)
        pad = max(4, int(H * 0.004))
        y1 = H - 1 - pad; y0 = max(img.footer_limit(H), y1 - int(H * 0.115 * band_scale))
        x0 = int(W * 0.02); x1 = W - 1 - int(W * 0.02)
        samples = sorted(set(int(round(a + (b - a) * t)) for t in (0.1, 0.5, 0.9)))
        bands_l = [np.array(Image.fromarray(grab_frame(path, n, W, H)).convert("L"))[y0:y1 + 1] for n in samples]
        lum = float(np.mean([bl.mean() for bl in bands_l]))
        # mixed light/dark footage under a fresh panel: darken it harder and use white outlined
        # text, otherwise one text colour loses contrast over part of the band
        mixed = any((bl > 150).mean() > 0.15 and (bl < 90).mean() > 0.15 for bl in bands_l)
        fr_ = -0.45 if (mixed and style == "frost") else frost
        panel_luma = lum * (1 - abs(fr_)) + (255 * fr_ if fr_ > 0 else 0)
        tc, st = ((28, 28, 30), 0) if (style == "frost" and panel_luma > 140 and not mixed) else ((255, 255, 255), max(1, int(H * 0.0012)))
        r = dict(y0=y0, y1=y1, x0=x0, x1=x1, method="blur", bg=(0, 0, 0), text_color=tc, stroke=st, methods=[],
                 region="bottom", sx0=0, sx1=W - 1, card=False, band_luma=lum, frost=fr_)
        if emit(r, "bottom", a, b, "blur", len(ranges), inserted=True):
            flags.append("inserted_opening")
            log.append(f"no disclaimer visible in the first {opening_seconds:g}s; added one on frames {a}-{b}")

    for rj in rejected:
        log.append(f"range {rj['region']} {rj['a']}-{rj['b']}: {rj['reason']}, left untouched")
    if not stages:
        raise ValueError("No safe disclaimer placement. Check the original. " + (rejected[0]["reason"] if rejected else "Opening left untouched."))
    if len([x for x in accepted if not x.get("inserted")]) > 1: flags.append("multiple_ranges")
    fc = ";".join(stages) + f";{state['cur']}format=yuv420p"
    if os.path.abspath(out_path) == os.path.abspath(path):
        raise ValueError("output path equals the source path")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    cmd = ["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", fc, "-c:v", "libx264", "-preset", "slow",
           "-crf", "17", "-r", f"{fps:g}", "-c:a", "copy", "-movflags", "+faststart", out_path]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError("ffmpeg failed: " + (p.stderr or "").strip()[-800:])
    return dict(kind="video", W=W, H=H, fps=fps, frames=nframes, ranges=accepted, rejected=rejected,
                flags=sorted(set(flags)), log=log, out_path=out_path,
                method=accepted[0]["method"] if accepted else None)

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("--text-file", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--method", default="auto", choices=["auto", "solid", "frost", "soft"])
    ap.add_argument("--frost", type=float, default=-0.15)
    ap.add_argument("--blur-sigma", type=float, default=None)
    a = ap.parse_args()
    text = open(a.text_file, encoding="utf-8").read().strip()
    try:
        r = run_video(a.video, text, a.out, {"method": a.method, "frost": a.frost, "blur_sigma": a.blur_sigma})
        print("\n".join(r["log"]))
    except Exception as e:
        print(f"ERROR {e}", file=sys.stderr); sys.exit(1)
