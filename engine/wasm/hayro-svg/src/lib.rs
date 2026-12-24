use std::alloc::{Layout, alloc, dealloc};
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

mod svg_crop;
use svg_crop::{SvgScene, crop_svg_fallback};

use hayro_interpret::font::{Glyph, GlyphRun};
use hayro_interpret::kurbo::{
    Affine, BezPath, Cap, Join, Line, ParamCurve, PathEl, PathSeg, Point, Rect, Shape, Stroke,
    StrokeOpts, stroke as expand_stroke,
};
use hayro_interpret::{
    BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, FillRule, Image, ImageDrawProps,
    InterpreterCache, InterpreterSettings, SoftMask, StrokeProps, TransformExt, interpret_page,
};
use hayro_syntax::object::{Array, Dict, MaybeRef, Name, Object, ObjectIdentifier, Rect as PdfRect, Stream};
use hayro_syntax::page::Rotation;

// Single-threaded WASM module: store open documents by handle, the active
// cropped page scene for each open document, and the last output buffer.
thread_local! {
    static DOCS: RefCell<Vec<Option<hayro_syntax::Pdf>>> = const { RefCell::new(Vec::new()) };
    static LAST_OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static SCENES: RefCell<HashMap<i32, (usize, SvgScene)>> = RefCell::new(HashMap::new());
}

fn fnv1a_128_step(h: &mut u128, bytes: &[u8]) {
    const PRIME: u128 = 0x0000_0000_0100_0000_0000_0000_0000_013b;
    for &b in bytes {
        *h ^= b as u128;
        *h = h.wrapping_mul(PRIME);
    }
}

fn hash_outline(path: &BezPath) -> u128 {
    let mut h: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    let push_pt = |h: &mut u128, x: f64, y: f64| {
        let qx = (x * 1000.0).round() as i64;
        let qy = (y * 1000.0).round() as i64;
        fnv1a_128_step(h, &qx.to_le_bytes());
        fnv1a_128_step(h, &qy.to_le_bytes());
    };
    for el in path.elements() {
        match *el {
            PathEl::MoveTo(p) => {
                fnv1a_128_step(&mut h, &[1]);
                push_pt(&mut h, p.x, p.y);
            }
            PathEl::LineTo(p) => {
                fnv1a_128_step(&mut h, &[2]);
                push_pt(&mut h, p.x, p.y);
            }
            PathEl::QuadTo(p1, p2) => {
                fnv1a_128_step(&mut h, &[3]);
                push_pt(&mut h, p1.x, p1.y);
                push_pt(&mut h, p2.x, p2.y);
            }
            PathEl::CurveTo(p1, p2, p3) => {
                fnv1a_128_step(&mut h, &[4]);
                push_pt(&mut h, p1.x, p1.y);
                push_pt(&mut h, p2.x, p2.y);
                push_pt(&mut h, p3.x, p3.y);
            }
            PathEl::ClosePath => {
                fnv1a_128_step(&mut h, &[5]);
            }
        }
    }
    h
}

fn mix_stroke(h: &mut u128, sp: &StrokeProps) {
    let q = |v: f32| ((v as f64) * 1000.0).round() as i64;
    fnv1a_128_step(h, &q(sp.line_width).to_le_bytes());
    let cap: u8 = match sp.line_cap {
        Cap::Butt => 0,
        Cap::Round => 1,
        Cap::Square => 2,
    };
    let join: u8 = match sp.line_join {
        Join::Miter => 0,
        Join::Round => 1,
        Join::Bevel => 2,
    };
    fnv1a_128_step(h, &[cap, join]);
    fnv1a_128_step(h, &q(sp.miter_limit).to_le_bytes());
    fnv1a_128_step(h, &q(sp.dash_offset).to_le_bytes());
    fnv1a_128_step(h, &(sp.dash_array.len() as u32).to_le_bytes());
    for &d in &sp.dash_array {
        fnv1a_128_step(h, &q(d).to_le_bytes());
    }
}

fn mix_mode(mut h: u128, mode: &DrawMode) -> u128 {
    match mode {
        DrawMode::Fill(_) => {
            fnv1a_128_step(&mut h, &[10]);
        }
        DrawMode::Stroke(sp) => {
            fnv1a_128_step(&mut h, &[11]);
            mix_stroke(&mut h, sp);
        }
        DrawMode::FillAndStroke(_, sp) => {
            fnv1a_128_step(&mut h, &[12]);
            mix_stroke(&mut h, sp);
        }
        DrawMode::Invisible => {}
    }
    h
}

const FLAG_CLIPPED_EMPTY: u32 = 0;
const FLAG_HAS_BBOX: u32 = 1;
const FLAG_UNCLIPPED: u32 = 2;

struct ClipEntry {
    path: BezPath,
    fill: FillRule,
    bbox: Rect,
    is_rect: bool,
}

fn close_subpaths(path: &BezPath) -> BezPath {
    let mut out = BezPath::new();
    let mut open = false;
    for el in path.elements() {
        match *el {
            PathEl::MoveTo(p) => {
                if open {
                    out.close_path();
                }
                out.move_to(p);
                open = false;
            }
            PathEl::LineTo(p) => {
                out.line_to(p);
                open = true;
            }
            PathEl::QuadTo(p1, p2) => {
                out.quad_to(p1, p2);
                open = true;
            }
            PathEl::CurveTo(p1, p2, p3) => {
                out.curve_to(p1, p2, p3);
                open = true;
            }
            PathEl::ClosePath => {
                out.close_path();
                open = false;
            }
        }
    }
    if open {
        out.close_path();
    }
    out
}

impl ClipEntry {
    fn from_clip(clip: &ClipPath) -> Self {
        // PDF 1.7 §8.5.4: clipping paths implicitly close every open subpath
        // before winding / even-odd evaluation.
        let path = close_subpaths(&clip.path);
        let bbox = path.bounding_box();
        let is_rect = is_axis_aligned_rect(&path, bbox);
        Self {
            path,
            fill: clip.fill,
            bbox,
            is_rect,
        }
    }

    fn contains_point(&self, pt: Point) -> bool {
        if !self.bbox.contains(pt) {
            return false;
        }
        if self.is_rect {
            return true;
        }
        let w = self.path.winding(pt);
        match self.fill {
            FillRule::NonZero => w != 0,
            FillRule::EvenOdd => (w & 1) != 0,
        }
    }

    fn covers_rect(&self, r: Rect) -> bool {
        if self.bbox.x0 > r.x0
            || self.bbox.y0 > r.y0
            || self.bbox.x1 < r.x1
            || self.bbox.y1 < r.y1
        {
            return false;
        }
        if self.is_rect {
            return true;
        }
        // A general closed clip path covers `r` iff the center of `r` is inside
        // the clip and no boundary segment of the clip intersects `r` (so the
        // winding number is constant across the entire rectangle).
        if !self.contains_point(r.center()) {
            return false;
        }
        let expanded = r.inflate(1e-4, 1e-4);
        let edges = [
            Line::new((expanded.x0, expanded.y0), (expanded.x1, expanded.y0)),
            Line::new((expanded.x1, expanded.y0), (expanded.x1, expanded.y1)),
            Line::new((expanded.x1, expanded.y1), (expanded.x0, expanded.y1)),
            Line::new((expanded.x0, expanded.y1), (expanded.x0, expanded.y0)),
        ];
        for seg in self.path.segments() {
            let bb = seg.bounding_box();
            if bb.x1 < expanded.x0
                || bb.x0 > expanded.x1
                || bb.y1 < expanded.y0
                || bb.y0 > expanded.y1
            {
                continue;
            }
            if expanded.contains(seg.start()) || expanded.contains(seg.end()) {
                return false;
            }
            if let PathSeg::Line(l) = seg
                && ((l.p0.y - l.p1.y).abs() <= 1e-9 || (l.p0.x - l.p1.x).abs() <= 1e-9)
            {
                return false;
            }
            if edges.iter().any(|&edge| {
                seg.intersect_line(edge)
                    .iter()
                    .any(|hit| hit.line_t >= -1e-6 && hit.line_t <= 1.0 + 1e-6)
            }) {
                return false;
            }
        }
        true
    }
}

fn is_axis_aligned_rect(path: &BezPath, bbox: Rect) -> bool {
    if bbox.width() <= 0.0 || bbox.height() <= 0.0 {
        return false;
    }
    let eps = 1e-3;
    let corner_mask = |p: Point| -> Option<u8> {
        let cx = if (p.x - bbox.x0).abs() <= eps {
            0u8
        } else if (p.x - bbox.x1).abs() <= eps {
            1u8
        } else {
            return None;
        };
        let cy = if (p.y - bbox.y0).abs() <= eps {
            0u8
        } else if (p.y - bbox.y1).abs() <= eps {
            2u8
        } else {
            return None;
        };
        Some(1u8 << (cx | cy))
    };
    let axis_aligned = |a: Point, b: Point| {
        (a.x - b.x).abs() <= eps || (a.y - b.y).abs() <= eps
    };
    let mut subpaths = 0u32;
    let mut lines = 0u32;
    let mut seen_corners = 0u8;
    let mut start: Option<Point> = None;
    let mut prev: Option<Point> = None;
    for el in path.elements() {
        match *el {
            PathEl::MoveTo(p) => {
                subpaths += 1;
                let Some(mask) = corner_mask(p) else {
                    return false;
                };
                if subpaths > 1 {
                    return false;
                }
                seen_corners |= mask;
                start = Some(p);
                prev = Some(p);
            }
            PathEl::LineTo(p) => {
                lines += 1;
                let (Some(mask), Some(a)) = (corner_mask(p), prev) else {
                    return false;
                };
                if lines > 4 || !axis_aligned(a, p) {
                    return false;
                }
                seen_corners |= mask;
                prev = Some(p);
            }
            PathEl::ClosePath => {
                if let (Some(a), Some(s)) = (prev, start)
                    && !axis_aligned(a, s)
                {
                    return false;
                }
            }
            PathEl::QuadTo(_, _) | PathEl::CurveTo(_, _, _) => return false,
        }
    }
    if let (Some(a), Some(s)) = (prev, start)
        && !axis_aligned(a, s)
    {
        return false;
    }
    subpaths == 1 && (lines == 3 || lines == 4) && seen_corners == 0b1111
}

fn stroke_style(sp: &StrokeProps, props_transform: Affine) -> Stroke {
    let width = if sp.line_width > 0.0 {
        sp.line_width as f64
    } else {
        // PDF 1.7 §8.4.3.2: line width 0 paints a 1-device-pixel hairline.
        let [a, b, c, d, _, _] = props_transform.as_coeffs();
        let scale = (a.hypot(b)).max(c.hypot(d)).max(1e-3);
        1.0 / (3.0 * scale)
    };
    let mut s = Stroke::new(width)
        .with_caps(sp.line_cap)
        .with_join(sp.line_join)
        .with_miter_limit(sp.miter_limit as f64);
    if !sp.dash_array.is_empty() {
        let dashes: Vec<f64> = sp.dash_array.iter().map(|&d| d as f64).collect();
        s = s.with_dashes(sp.dash_offset as f64, dashes);
    }
    s
}

fn eval_clipped_shape(
    shape: &BezPath,
    clips: &[ClipEntry],
    page_rect: Rect,
    ox: f64,
    oy: f64,
    base_hash: u128,
) -> Option<(u128, Rect)> {
    let shape_bbox = shape.bounding_box();
    let mut bbox = shape_bbox.intersect(page_rect);
    for c in clips {
        bbox = bbox.intersect(c.bbox);
    }
    if bbox.width() <= 0.0 || bbox.height() <= 0.0 {
        return None;
    }
    // Scale each axis independently so narrow clipped strips (e.g. 1pt x 144pt)
    // keep full 3x sampling across their narrow dimension while bounding total work.
    // Anchor the grid to (bbox.x0, bbox.y0) so sampling is translation-invariant
    // when a clipped glyph and its clip move together during reflow.
    let scale_x = (120.0 / bbox.width()).min(3.0).max(1.0 / bbox.width());
    let scale_y = (120.0 / bbox.height()).min(3.0).max(1.0 / bbox.height());
    let nx = ((bbox.width() * scale_x) - 1e-5).ceil().max(1.0) as i32;
    let ny = ((bbox.height() * scale_y) - 1e-5).ceil().max(1.0) as i32;
    let dx = bbox.width() / nx as f64;
    let dy = bbox.height() / ny as f64;
    let mut vx0 = i32::MAX;
    let mut vy0 = i32::MAX;
    let mut vx1 = i32::MIN;
    let mut vy1 = i32::MIN;
    for y in 0..ny {
        let py = bbox.y0 + (y as f64 + 0.5) * dy;
        for x in 0..nx {
            let px = bbox.x0 + (x as f64 + 0.5) * dx;
            let pt = Point::new(px, py);
            if !clips.iter().all(|c| c.contains_point(pt)) {
                continue;
            }
            if shape.winding(pt) != 0 {
                vx0 = vx0.min(x);
                vy0 = vy0.min(y);
                vx1 = vx1.max(x + 1);
                vy1 = vy1.max(y + 1);
            }
        }
    }
    if vx1 <= vx0 || vy1 <= vy0 {
        return None;
    }
    let vis_rect = Rect::new(
        bbox.x0 + vx0 as f64 * dx,
        bbox.y0 + vy0 as f64 * dy,
        bbox.x0 + vx1 as f64 * dx,
        bbox.y0 + vy1 as f64 * dy,
    );
    let mut h = base_hash;
    // Hash exact active clip geometry relative to the glyph origin (ox, oy)
    // at 0.001pt resolution so fine clip changes (such as a 0.8pt even-odd
    // cutout band or 0.04pt height change) are never lost to sampling-grid
    // aliasing, while remaining invariant when glyph and clip reflow together.
    let q = |v: f64| (v * 1000.0 + 1e-3).round() as i64;
    let mix_pt = |h: &mut u128, p: Point| {
        fnv1a_128_step(h, &q(p.x - ox).to_le_bytes());
        fnv1a_128_step(h, &q(p.y - oy).to_le_bytes());
    };
    for c in clips {
        if c.covers_rect(shape_bbox) {
            continue;
        }
        fnv1a_128_step(
            &mut h,
            &[match c.fill {
                FillRule::NonZero => 1,
                FillRule::EvenOdd => 2,
            }],
        );
        if c.is_rect {
            let r = c.bbox.intersect(shape_bbox);
            fnv1a_128_step(&mut h, &[10]);
            mix_pt(&mut h, Point::new(r.x0, r.y0));
            mix_pt(&mut h, Point::new(r.x1, r.y1));
        } else {
            fnv1a_128_step(&mut h, &[11]);
            for el in c.path.elements() {
                match *el {
                    PathEl::MoveTo(p) => {
                        fnv1a_128_step(&mut h, &[1]);
                        mix_pt(&mut h, p);
                    }
                    PathEl::LineTo(p) => {
                        fnv1a_128_step(&mut h, &[2]);
                        mix_pt(&mut h, p);
                    }
                    PathEl::QuadTo(p1, p2) => {
                        fnv1a_128_step(&mut h, &[3]);
                        mix_pt(&mut h, p1);
                        mix_pt(&mut h, p2);
                    }
                    PathEl::CurveTo(p1, p2, p3) => {
                        fnv1a_128_step(&mut h, &[4]);
                        mix_pt(&mut h, p1);
                        mix_pt(&mut h, p2);
                        mix_pt(&mut h, p3);
                    }
                    PathEl::ClosePath => fnv1a_128_step(&mut h, &[5]),
                }
            }
        }
    }
    if shape_bbox.x0 < page_rect.x0
        || shape_bbox.y0 < page_rect.y0
        || shape_bbox.x1 > page_rect.x1
        || shape_bbox.y1 > page_rect.y1
    {
        let r = shape_bbox.intersect(page_rect);
        fnv1a_128_step(&mut h, &[12]);
        mix_pt(&mut h, Point::new(r.x0, r.y0));
        mix_pt(&mut h, Point::new(r.x1, r.y1));
    }
    Some((h, vis_rect))
}

fn transform_rect(m: Affine, r: Rect) -> Rect {
    let p0 = m * Point::new(r.x0, r.y0);
    let p1 = m * Point::new(r.x1, r.y0);
    let p2 = m * Point::new(r.x0, r.y1);
    let p3 = m * Point::new(r.x1, r.y1);
    Rect::new(
        p0.x.min(p1.x).min(p2.x).min(p3.x),
        p0.y.min(p1.y).min(p2.y).min(p3.y),
        p0.x.max(p1.x).max(p2.x).max(p3.x),
        p0.y.max(p1.y).max(p2.y).max(p3.y),
    )
}

struct GlyphCollector {
    out: Vec<u8>,
    cache: HashMap<u128, Option<(Arc<BezPath>, Rect, u128)>>,
    clips: Vec<ClipEntry>,
    page_rect: Rect,
    // Track the immediately preceding Fill run so Fill+Stroke (2 Tr / 6 Tr),
    // which hayro-interpret splits into Fill followed by Stroke at identical
    // glyph origins, folds both into one record instead of emitting two entries.
    last_fill: Vec<(usize, f32, f32)>,
}

impl GlyphCollector {
    fn write_record(&mut self, ox: f32, oy: f32, digest: u128, flags: u32, bbox: Rect) {
        self.out.extend_from_slice(&ox.to_le_bytes());
        self.out.extend_from_slice(&oy.to_le_bytes());
        self.out.extend_from_slice(&digest.to_le_bytes());
        self.out.extend_from_slice(&flags.to_le_bytes());
        self.out.extend_from_slice(&(bbox.x0 as f32).to_le_bytes());
        self.out.extend_from_slice(&(bbox.y0 as f32).to_le_bytes());
        self.out.extend_from_slice(&(bbox.x1 as f32).to_le_bytes());
        self.out.extend_from_slice(&(bbox.y1 as f32).to_le_bytes());
    }

    fn eval_glyph(
        &self,
        outline: &BezPath,
        outline_bbox: Rect,
        base_digest: u128,
        props_transform: Affine,
        glyph_transform: Affine,
        mode: &DrawMode,
    ) -> (u128, u32, Rect) {
        let total = props_transform * glyph_transform;
        let origin = total.translation();
        let digest = mix_mode(base_digest, mode);
        match mode {
            DrawMode::Fill(_) => {
                let bbox = transform_rect(total, outline_bbox);
                let clipped = !self.clips.iter().all(|c| c.covers_rect(bbox))
                    || bbox.x0 < self.page_rect.x0
                    || bbox.y0 < self.page_rect.y0
                    || bbox.x1 > self.page_rect.x1
                    || bbox.y1 > self.page_rect.y1;
                if !clipped {
                    return (digest, FLAG_UNCLIPPED, Rect::ZERO);
                }
                let mut page_path = outline.clone();
                page_path.apply_affine(total);
                match eval_clipped_shape(&page_path, &self.clips, self.page_rect, origin.x, origin.y, digest) {
                    Some((h, vis)) => (h, FLAG_HAS_BBOX, vis),
                    None => (digest, FLAG_CLIPPED_EMPTY, Rect::ZERO),
                }
            }
            DrawMode::Stroke(sp) | DrawMode::FillAndStroke(_, sp) => {
                let mut local = outline.clone();
                local.apply_affine(glyph_transform);
                let mut stroked = expand_stroke(
                    &local,
                    &stroke_style(sp, props_transform),
                    &StrokeOpts::default(),
                    0.25,
                );
                stroked.apply_affine(props_transform);
                let sbbox = stroked.bounding_box();
                let clipped = !self.clips.iter().all(|c| c.covers_rect(sbbox))
                    || sbbox.x0 < self.page_rect.x0
                    || sbbox.y0 < self.page_rect.y0
                    || sbbox.x1 > self.page_rect.x1
                    || sbbox.y1 > self.page_rect.y1;
                if !clipped {
                    return (digest, FLAG_HAS_BBOX, sbbox.intersect(self.page_rect));
                }
                match eval_clipped_shape(&stroked, &self.clips, self.page_rect, origin.x, origin.y, digest) {
                    Some((h, vis)) => (h, FLAG_HAS_BBOX, vis),
                    None => (digest, FLAG_CLIPPED_EMPTY, Rect::ZERO),
                }
            }
            DrawMode::Invisible => (digest, FLAG_CLIPPED_EMPTY, Rect::ZERO),
        }
    }
}

impl<'a> Device<'a> for GlyphCollector {
    fn draw_path(&mut self, _path: &BezPath, _props: DrawProps<'a>, _draw_mode: &DrawMode) {}
    fn push_clip_path(&mut self, clip_path: &ClipPath) {
        self.clips.push(ClipEntry::from_clip(clip_path));
    }
    fn push_transparency_group(
        &mut self,
        _opacity: f32,
        _mask: Option<SoftMask<'a>>,
        _blend_mode: BlendMode,
        _isolated: bool,
        _knockout: bool,
    ) {
    }
    fn draw_glyph_run(
        &mut self,
        glyph_run: &GlyphRun<'_, 'a>,
        props: DrawProps<'a>,
        mode: &DrawMode,
    ) {
        if matches!(mode, DrawMode::Invisible) {
            return;
        }
        let mut items: Vec<(f32, f32, u128, u32, Rect)> = Vec::new();
        for pg in glyph_run.glyphs() {
            let Glyph::Outline(g) = &**pg else {
                continue;
            };
            let key = g.identifier().glyph_key();
            let cached = self
                .cache
                .entry(key)
                .or_insert_with(|| {
                    let path = g.outline();
                    if path.elements().is_empty() {
                        None
                    } else {
                        let bbox = path.bounding_box();
                        let h = hash_outline(&path);
                        Some((Arc::new(path), bbox, h))
                    }
                })
                .clone();
            let Some((outline, outline_bbox, base_digest)) = cached else {
                continue;
            };
            let origin = (props.transform * pg.transform()).translation();
            let (digest, flags, bbox) = self.eval_glyph(
                &outline,
                outline_bbox,
                base_digest,
                props.transform,
                pg.transform(),
                mode,
            );
            items.push((origin.x as f32, origin.y as f32, digest, flags, bbox));
        }
        if let DrawMode::Stroke(sp) = mode
            && !items.is_empty()
            && items.len() == self.last_fill.len()
            && items
                .iter()
                .zip(self.last_fill.iter())
                .all(|((x, y, _, _, _), &(_, fx, fy))| (x - fx).abs() < 1e-3 && (y - fy).abs() < 1e-3)
        {
            for ((_, _, s_digest, s_flags, s_bbox), &(off, _, _)) in
                items.iter().zip(self.last_fill.iter())
            {
                let mut h = u128::from_le_bytes(self.out[off + 8..off + 24].try_into().unwrap());
                let f_flags = u32::from_le_bytes(self.out[off + 24..off + 28].try_into().unwrap());
                let f_bbox = Rect::new(
                    f32::from_le_bytes(self.out[off + 28..off + 32].try_into().unwrap()) as f64,
                    f32::from_le_bytes(self.out[off + 32..off + 36].try_into().unwrap()) as f64,
                    f32::from_le_bytes(self.out[off + 36..off + 40].try_into().unwrap()) as f64,
                    f32::from_le_bytes(self.out[off + 40..off + 44].try_into().unwrap()) as f64,
                );
                fnv1a_128_step(&mut h, &[12]);
                mix_stroke(&mut h, sp);
                fnv1a_128_step(&mut h, &s_digest.to_le_bytes());
                fnv1a_128_step(&mut h, &s_flags.to_le_bytes());
                let (merged_flags, merged_bbox) = match (f_flags, *s_flags) {
                    (FLAG_CLIPPED_EMPTY, FLAG_CLIPPED_EMPTY) => (FLAG_CLIPPED_EMPTY, Rect::ZERO),
                    (FLAG_CLIPPED_EMPTY, _) => (FLAG_HAS_BBOX, *s_bbox),
                    (FLAG_HAS_BBOX, FLAG_CLIPPED_EMPTY) => (FLAG_HAS_BBOX, f_bbox),
                    (FLAG_HAS_BBOX, FLAG_HAS_BBOX) => (FLAG_HAS_BBOX, f_bbox.union(*s_bbox)),
                    (_, FLAG_HAS_BBOX) => (FLAG_HAS_BBOX, *s_bbox),
                    (f, _) => (f, f_bbox),
                };
                self.out[off + 8..off + 24].copy_from_slice(&h.to_le_bytes());
                self.out[off + 24..off + 28].copy_from_slice(&merged_flags.to_le_bytes());
                self.out[off + 28..off + 32].copy_from_slice(&(merged_bbox.x0 as f32).to_le_bytes());
                self.out[off + 32..off + 36].copy_from_slice(&(merged_bbox.y0 as f32).to_le_bytes());
                self.out[off + 36..off + 40].copy_from_slice(&(merged_bbox.x1 as f32).to_le_bytes());
                self.out[off + 40..off + 44].copy_from_slice(&(merged_bbox.y1 as f32).to_le_bytes());
            }
            self.last_fill.clear();
            return;
        }
        self.last_fill.clear();
        let record_fill = matches!(mode, DrawMode::Fill(_));
        for (ox, oy, digest, flags, bbox) in items {
            let off = self.out.len();
            self.write_record(ox, oy, digest, flags, bbox);
            if record_fill {
                self.last_fill.push((off, ox, oy));
            }
        }
    }
    fn draw_image(&mut self, _image: Image<'a, '_>, _props: ImageDrawProps<'a>) {}
    fn pop_clip(&mut self) {
        self.clips.pop();
    }
    fn pop_transparency_group(&mut self) {}
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let layout = Layout::from_size_align(len, 1).unwrap();
    unsafe { alloc(layout) }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let layout = Layout::from_size_align(len, 1).unwrap();
    unsafe { dealloc(ptr, layout) }
}

fn find_last_startxref(bytes: &[u8]) -> Option<usize> {
    let needle = b"startxref";
    let pos = bytes.windows(needle.len()).rposition(|w| w == needle)?;
    let rest = &bytes[pos + needle.len()..];
    let s = std::str::from_utf8(rest).ok()?;
    s.split_whitespace().next()?.parse::<usize>().ok()
}

fn appearance_ref<'a>(annot: &Dict<'a>) -> Option<(hayro_syntax::object::ObjRef, Stream<'a>)> {
    let ap = annot.get::<Dict<'a>>(b"AP")?;
    if let Some(MaybeRef::Ref(r)) = ap.get_raw::<Stream<'a>>(b"N")
        && let Some(s) = ap.get::<Stream<'a>>(b"N")
    {
        return Some((r, s));
    }
    if let Some(sub) = ap.get::<Dict<'a>>(b"N") {
        let key = annot.get::<Name<'a>>(b"AS")?;
        if let Some(MaybeRef::Ref(r)) = sub.get_raw::<Stream<'a>>(key.as_ref())
            && let Some(s) = sub.get::<Stream<'a>>(key.as_ref())
        {
            return Some((r, s));
        }
    }
    None
}

fn slice_span(container: &[u8], sub: &[u8]) -> Option<(usize, usize)> {
    let base = container.as_ptr() as usize;
    let start = sub.as_ptr() as usize;
    let end = start.checked_add(sub.len())?;
    let c_end = base.checked_add(container.len())?;
    if start >= base && end <= c_end {
        Some((start - base, end - base))
    } else {
        None
    }
}

// hayro-interpret ignores the PDF NoRotate annotation flag (bit 5 = 0x10).
// When a rotated page has visible NoRotate annotations (indirect or direct
// dictionaries inside /Annots), append a standard PDF incremental update
// wrapping each NoRotate annotation's /AP /N stream in its own fresh Form
// XObject with exact PDF 1.7 §12.5.3 placement and counter-rotation. Original
// shared /AP streams, arbitrary /AP /Matrix, and exact /Annots stacking order
// are all preserved untouched.
fn rewrite_norotate_annots(bytes: &[u8], pdf: &hayro_syntax::Pdf) -> Option<Vec<u8>> {
    struct Target {
        annot_id: Option<(u32, i32)>,
        flags: u32,
        ap_ref: hayro_syntax::object::ObjRef,
        ap_bbox: Rect,
        ap_matrix: Affine,
        rect: [f64; 4],
        rot: u8,
    }
    struct DirectPagePatch<'a> {
        annots_ref: Option<(u32, i32)>,
        page_id: Option<(u32, i32)>,
        page_data: &'a [u8],
        annots_data: &'a [u8],
        replacements: Vec<(usize, usize, usize)>,
    }
    let make_target = |annot_id: Option<(u32, i32)>, annot: &Dict<'_>, rot: u8| -> Option<Target> {
        let flags = annot.get::<u32>(b"F").unwrap_or(0);
        if flags & 0x22 != 0 || flags & 0x10 == 0 {
            return None;
        }
        let pdf_rect = annot.get::<PdfRect>(b"Rect")?;
        let w = (pdf_rect.x1 - pdf_rect.x0).abs();
        let h = (pdf_rect.y1 - pdf_rect.y0).abs();
        if w <= 0.0 || h <= 0.0 {
            return None;
        }
        let (ap_ref, ap_stream) = appearance_ref(annot)?;
        let ap_dict = ap_stream.dict();
        let bbox = ap_dict.get::<PdfRect>(b"BBox")?;
        let ap_matrix = ap_dict
            .get::<[f64; 6]>(b"Matrix")
            .map(Affine::new)
            .unwrap_or(Affine::IDENTITY);
        Some(Target {
            annot_id,
            flags,
            ap_ref,
            ap_bbox: Rect::new(bbox.x0, bbox.y0, bbox.x1, bbox.y1),
            ap_matrix,
            rect: [pdf_rect.x0, pdf_rect.y0, pdf_rect.x1, pdf_rect.y1],
            rot,
        })
    };
    let mut targets: Vec<Target> = Vec::new();
    let mut direct_patches: Vec<DirectPagePatch<'_>> = Vec::new();
    let mut seen_indirect: std::collections::HashSet<(u32, i32)> = std::collections::HashSet::new();
    for page in pdf.pages().iter() {
        let rot = match page.rotation() {
            Rotation::None => continue,
            Rotation::Horizontal => 1u8,
            Rotation::Flipped => 2u8,
            Rotation::FlippedHorizontal => 3u8,
        };
        let Some(annots) = page.raw().get::<Array<'_>>(b"Annots") else {
            continue;
        };
        let annots_data = annots.data();
        let mut page_replacements: Vec<(usize, usize, usize)> = Vec::new();
        for item in annots.raw_iter() {
            match item {
                MaybeRef::Ref(annot_ref) => {
                    let key = (annot_ref.obj_number, annot_ref.gen_number);
                    if seen_indirect.contains(&key) {
                        continue;
                    }
                    let Some(annot) = pdf
                        .xref()
                        .get::<Dict<'_>>(ObjectIdentifier::new(annot_ref.obj_number, annot_ref.gen_number))
                    else {
                        continue;
                    };
                    if let Some(target) = make_target(Some(key), &annot, rot) {
                        seen_indirect.insert(key);
                        targets.push(target);
                    }
                }
                MaybeRef::NotRef(Object::Dict(annot)) => {
                    let Some((start, end)) = slice_span(annots_data, annot.data()) else {
                        continue;
                    };
                    if let Some(target) = make_target(None, &annot, rot) {
                        let idx = targets.len();
                        targets.push(target);
                        page_replacements.push((start, end, idx));
                    }
                }
                MaybeRef::NotRef(_) => {}
            }
        }
        if !page_replacements.is_empty() {
            let annots_ref = page
                .raw()
                .get_ref(b"Annots")
                .map(|r| (r.obj_number, r.gen_number));
            let page_id = page
                .raw()
                .obj_id()
                .map(|id| (id.obj_number, id.gen_number));
            let page_data = page.raw().data();
            if annots_ref.is_some()
                || (page_id.is_some() && slice_span(page_data, annots_data).is_some())
            {
                direct_patches.push(DirectPagePatch {
                    annots_ref,
                    page_id,
                    page_data,
                    annots_data,
                    replacements: page_replacements,
                });
            }
        }
    }
    if targets.is_empty() {
        return None;
    }
    let prev_xref = find_last_startxref(bytes)?;
    let root = pdf.xref().root_id();
    let mut max_obj = root.obj_number;
    for t in &targets {
        if let Some((aid, _)) = t.annot_id {
            max_obj = max_obj.max(aid);
        }
        max_obj = max_obj.max(t.ap_ref.obj_number);
    }
    for p in &direct_patches {
        if let Some((id, _)) = p.annots_ref {
            max_obj = max_obj.max(id);
        }
        if let Some((id, _)) = p.page_id {
            max_obj = max_obj.max(id);
        }
    }
    // Scan for any larger /Size in trailer/xref dicts so our new wrapper object
    // IDs never collide with existing objects.
    let size_needle = b"/Size";
    for (idx, w) in bytes.windows(size_needle.len()).enumerate() {
        if w == size_needle
            && let Ok(s) = std::str::from_utf8(&bytes[idx + size_needle.len()..bytes.len().min(idx + 32)])
            && let Some(tok) = s.split_whitespace().next()
            && let Ok(n) = tok.trim_end_matches(|c: char| !c.is_ascii_digit()).parse::<u32>()
        {
            max_obj = max_obj.max(n);
        }
    }
    let mut next_id = max_obj + 1;
    while pdf.xref().get::<Object<'_>>(ObjectIdentifier::new(next_id, 0)).is_some() {
        next_id += 1;
    }

    let mut out = bytes.to_vec();
    if !out.ends_with(b"\n") {
        out.push(b'\n');
    }
    let mut entries: Vec<(u32, i32, usize)> = Vec::new();
    let mut assigned_ids: Vec<(u32, i32)> = Vec::with_capacity(targets.len());
    for t in targets {
        let l = t.rect[0].min(t.rect[2]);
        let r = t.rect[0].max(t.rect[2]);
        let b = t.rect[1].min(t.rect[3]);
        let top = t.rect[1].max(t.rect[3]);
        let w = r - l;
        let h = top - b;
        let tb = transform_rect(t.ap_matrix, t.ap_bbox);
        let sx = if tb.width() > 0.0 { w / tb.width() } else { 1.0 };
        let sy = if tb.height() > 0.0 { h / tb.height() } else { 1.0 };
        let tx = -tb.x0 * sx;
        let ty = -tb.y0 * sy;
        let (ca, cb, cc, cd, new_rect) = match t.rot {
            1 => (0, 1, -1, 0, [l, top, l + h, top + w]),
            2 => (-1, 0, 0, -1, [l - w, top, l, top + h]),
            _ => (0, -1, 1, 0, [l - h, top - w, l, top]),
        };
        let wrapper_id = next_id;
        next_id += 1;
        let stream_body = format!("q {sx} 0 0 {sy} {tx} {ty} cm /A Do Q");
        let wrapper_off = out.len();
        out.extend_from_slice(
            format!(
                "{wrapper_id} 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 {w} {h}] /Matrix [{ca} {cb} {cc} {cd} 0 0] /Resources << /XObject << /A {} {} R >> >> /Length {} >>\nstream\n{stream_body}\nendstream\nendobj\n",
                t.ap_ref.obj_number,
                t.ap_ref.gen_number,
                stream_body.len(),
            )
            .as_bytes(),
        );
        entries.push((wrapper_id, 0, wrapper_off));

        let (aid, agen) = match t.annot_id {
            Some(id) => id,
            None => {
                let id = next_id;
                next_id += 1;
                (id, 0)
            }
        };
        assigned_ids.push((aid, agen));
        let annot_off = out.len();
        out.extend_from_slice(
            format!(
                "{aid} {agen} obj\n<< /Type /Annot /F {} /Rect [{} {} {} {}] /AP << /N {wrapper_id} 0 R >> >>\nendobj\n",
                t.flags & !0x10,
                new_rect[0],
                new_rect[1],
                new_rect[2],
                new_rect[3],
            )
            .as_bytes(),
        );
        entries.push((aid, agen, annot_off));
    }
    for mut patch in direct_patches {
        patch.replacements.sort_by_key(|&(start, _, _)| start);
        let mut new_annots = Vec::with_capacity(patch.annots_data.len() + 32);
        let mut pos = 0usize;
        for (start, end, target_idx) in patch.replacements {
            if start < pos || end > patch.annots_data.len() {
                continue;
            }
            new_annots.extend_from_slice(&patch.annots_data[pos..start]);
            let (aid, agen) = assigned_ids[target_idx];
            new_annots.extend_from_slice(format!(" {aid} {agen} R ").as_bytes());
            pos = end;
        }
        new_annots.extend_from_slice(&patch.annots_data[pos..]);
        if let Some((id, gen_num)) = patch.annots_ref {
            let off = out.len();
            out.extend_from_slice(format!("{id} {gen_num} obj\n[").as_bytes());
            out.extend_from_slice(&new_annots);
            out.extend_from_slice(b"]\nendobj\n");
            entries.push((id, gen_num, off));
        } else if let Some((id, gen_num)) = patch.page_id
            && let Some((arr_start, arr_end)) = slice_span(patch.page_data, patch.annots_data)
        {
            let off = out.len();
            out.extend_from_slice(format!("{id} {gen_num} obj\n").as_bytes());
            out.extend_from_slice(&patch.page_data[..arr_start]);
            out.extend_from_slice(&new_annots);
            out.extend_from_slice(&patch.page_data[arr_end..]);
            out.extend_from_slice(b"\nendobj\n");
            entries.push((id, gen_num, off));
        }
    }
    if entries.is_empty() {
        return None;
    }
    entries.sort_by_key(|&(id, _, _)| id);
    let xref_off = out.len();
    out.extend_from_slice(b"xref\n");
    for (id, gen_num, off) in entries {
        out.extend_from_slice(format!("{id} 1\n{off:010} {gen_num:05} n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {next_id} /Root {} {} R /Prev {prev_xref} >>\nstartxref\n{xref_off}\n%%EOF\n",
            root.obj_number, root.gen_number,
        )
        .as_bytes(),
    );
    Some(out)
}

#[unsafe(no_mangle)]
pub extern "C" fn doc_open(ptr: *const u8, len: usize) -> i32 {
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec();
    let Ok(mut pdf) = hayro_syntax::Pdf::new(Arc::new(bytes.clone())) else {
        return -1;
    };
    if let Some(updated) = rewrite_norotate_annots(&bytes, &pdf)
        && let Ok(reopened) = hayro_syntax::Pdf::new(Arc::new(updated))
    {
        pdf = reopened;
    }
    DOCS.with(|docs| {
        let mut docs = docs.borrow_mut();
        for (i, slot) in docs.iter_mut().enumerate() {
            if slot.is_none() {
                *slot = Some(pdf);
                return i as i32;
            }
        }
        docs.push(Some(pdf));
        (docs.len() - 1) as i32
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn doc_close(handle: i32) {
    if handle < 0 {
        return;
    }
    SCENES.with(|cache| {
        cache.borrow_mut().remove(&handle);
    });
    DOCS.with(|docs| {
        if let Some(slot) = docs.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn page_svg_crop(
    handle: i32,
    page_idx: usize,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
) -> i32 {
    if handle < 0 {
        return -1;
    }
    let hit = SCENES.with(|cache| {
        let cache = cache.borrow();
        cache.get(&handle).and_then(|(cached_page, scene)| {
            (*cached_page == page_idx).then(|| scene.crop(x0, y0, x1, y1))
        })
    });
    let cropped = if let Some(svg) = hit {
        svg
    } else {
        // Release the document's previous page before converting the next one.
        SCENES.with(|cache| {
            cache.borrow_mut().remove(&handle);
        });
        let rendered = DOCS.with(|docs| {
            let docs = docs.borrow();
            let Some(Some(pdf)) = docs.get(handle as usize) else {
                return None;
            };
            let pages = pdf.pages();
            let page = pages.get(page_idx)?;
            let cache = hayro_svg::RenderCache::new();
            Some(hayro_svg::convert(
                page,
                &cache,
                &hayro_interpret::InterpreterSettings::default(),
                &hayro_svg::SvgRenderSettings::default(),
            ))
        });
        let Some(full_svg) = rendered else {
            return -1;
        };
        match SvgScene::parse(full_svg) {
            Ok(scene) => {
                let svg = scene.crop(x0, y0, x1, y1);
                SCENES.with(|cache| {
                    cache.borrow_mut().insert(handle, (page_idx, scene));
                });
                svg
            }
            Err(original) => crop_svg_fallback(&original, x0, y0, x1, y1),
        }
    };
    let bytes = cropped.into_bytes();
    let len = bytes.len() as i32;
    LAST_OUT.with(|out| *out.borrow_mut() = bytes);
    len
}

#[unsafe(no_mangle)]
pub extern "C" fn crop_svg_str(
    ptr: *const u8,
    len: usize,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
) -> i32 {
    if ptr.is_null() {
        return -1;
    }
    let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
    let Ok(svg) = std::str::from_utf8(slice) else {
        return -1;
    };
    let cropped = match SvgScene::parse(svg.to_string()) {
        Ok(scene) => scene.crop(x0, y0, x1, y1),
        Err(original) => crop_svg_fallback(&original, x0, y0, x1, y1),
    };
    let bytes = cropped.into_bytes();
    let out_len = bytes.len() as i32;
    LAST_OUT.with(|out| *out.borrow_mut() = bytes);
    out_len
}

#[unsafe(no_mangle)]
pub extern "C" fn page_svg(handle: i32, page_idx: usize) -> i32 {
    if handle < 0 {
        return -1;
    }
    let result = DOCS.with(|docs| {
        let docs = docs.borrow();
        let Some(Some(pdf)) = docs.get(handle as usize) else {
            return None;
        };
        let pages = pdf.pages();
        let page = pages.get(page_idx)?;
        let cache = hayro_svg::RenderCache::new();
        let svg = hayro_svg::convert(
            page,
            &cache,
            &hayro_interpret::InterpreterSettings::default(),
            &hayro_svg::SvgRenderSettings::default(),
        );
        Some(svg.into_bytes())
    });
    match result {
        Some(bytes) => {
            let len = bytes.len() as i32;
            LAST_OUT.with(|out| *out.borrow_mut() = bytes);
            len
        }
        None => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn page_glyphs(handle: i32, page_idx: usize) -> i32 {
    if handle < 0 {
        return -1;
    }
    let result = DOCS.with(|docs| {
        let docs = docs.borrow();
        let Some(Some(pdf)) = docs.get(handle as usize) else {
            return None;
        };
        let pages = pdf.pages();
        let page = pages.get(page_idx)?;
        let cache = InterpreterCache::new();
        let page_rect = Rect::new(
            0.0,
            0.0,
            page.render_dimensions().0 as f64,
            page.render_dimensions().1 as f64,
        );
        let mut state = Context::new(
            page.initial_transform(true).to_kurbo(),
            page_rect,
            &cache,
            page.xref(),
            InterpreterSettings::default(),
        );
        let mut device = GlyphCollector {
            out: Vec::new(),
            cache: HashMap::new(),
            clips: Vec::new(),
            page_rect,
            last_fill: Vec::new(),
        };
        interpret_page(page, &mut state, &mut device);
        Some(device.out)
    });
    match result {
        Some(bytes) => {
            let len = bytes.len() as i32;
            LAST_OUT.with(|out| *out.borrow_mut() = bytes);
            len
        }
        None => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn output_ptr() -> *const u8 {
    LAST_OUT.with(|out| out.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn clear_output() {
    LAST_OUT.with(|out| {
        let mut buf = out.borrow_mut();
        buf.clear();
        buf.shrink_to_fit();
    });
}
