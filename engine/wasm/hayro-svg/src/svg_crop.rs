use std::collections::{HashMap, HashSet, VecDeque};
use std::ops::Range;

use hayro_interpret::kurbo::{Affine, BezPath, Point, Rect, Shape};

const AA_GUARD: f64 = 0.75;

#[derive(Debug)]
struct XmlNode {
    tag: Range<usize>,
    open_start: usize,
    open_end: usize,
    close_start: usize,
    close_end: usize,
    self_closing: bool,
    attrs: Vec<(Range<usize>, Range<usize>)>,
    children: Vec<usize>,
}

impl XmlNode {
    fn tag_str<'a>(&self, src: &'a str) -> &'a str {
        &src[self.tag.clone()]
    }

    fn attr<'a>(&self, src: &'a str, name: &str) -> Option<&'a str> {
        for (k, v) in &self.attrs {
            if &src[k.clone()] == name {
                return Some(&src[v.clone()]);
            }
        }
        None
    }

    fn byte_range(&self) -> Range<usize> {
        self.open_start..self.close_end
    }
}

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

fn is_name_char(b: u8) -> bool {
    !is_ws(b) && !matches!(b, b'/' | b'>' | b'=' | b'<' | b'"' | b'\'')
}

fn parse_xml(src: &str) -> Option<(Vec<XmlNode>, usize)> {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut nodes: Vec<XmlNode> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut root: Option<usize> = None;

    while i < len {
        while i < len && bytes[i] != b'<' {
            i += 1;
        }
        if i >= len {
            break;
        }
        let open_start = i;
        if i + 1 >= len {
            return None;
        }
        let next = bytes[i + 1];
        if next == b'!' && bytes[i..].starts_with(b"<!--") {
            let end = src[i + 4..].find("-->")?;
            i = i + 4 + end + 3;
            continue;
        }
        if next == b'!' && bytes[i..].starts_with(b"<![CDATA[") {
            let end = src[i + 9..].find("]]>")?;
            i = i + 9 + end + 3;
            continue;
        }
        if next == b'?' {
            let end = src[i + 2..].find("?>")?;
            i = i + 2 + end + 2;
            continue;
        }
        if next == b'!' {
            let mut depth = 0i32;
            i += 2;
            while i < len {
                match bytes[i] {
                    b'[' => depth += 1,
                    b']' => depth -= 1,
                    b'>' if depth <= 0 => {
                        i += 1;
                        break;
                    }
                    b'"' | b'\'' => {
                        let q = bytes[i];
                        i += 1;
                        while i < len && bytes[i] != q {
                            i += 1;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }
            continue;
        }
        if next == b'/' {
            let close_start = open_start;
            i += 2;
            while i < len && is_ws(bytes[i]) {
                i += 1;
            }
            let name_start = i;
            while i < len && is_name_char(bytes[i]) {
                i += 1;
            }
            let close_name = &src[name_start..i];
            while i < len && bytes[i] != b'>' {
                i += 1;
            }
            if i >= len {
                return None;
            }
            let close_end = i + 1;
            i = close_end;
            let idx = stack.pop()?;
            if nodes[idx].tag_str(src) != close_name {
                return None;
            }
            nodes[idx].close_start = close_start;
            nodes[idx].close_end = close_end;
            continue;
        }

        i += 1;
        let tag_start = i;
        while i < len && is_name_char(bytes[i]) {
            i += 1;
        }
        let tag_end = i;
        if tag_start == tag_end {
            return None;
        }
        let mut attrs = Vec::new();
        let mut self_closing = false;
        loop {
            while i < len && is_ws(bytes[i]) {
                i += 1;
            }
            if i >= len {
                return None;
            }
            if bytes[i] == b'>' {
                i += 1;
                break;
            }
            if bytes[i] == b'/' && i + 1 < len && bytes[i + 1] == b'>' {
                self_closing = true;
                i += 2;
                break;
            }
            let k_start = i;
            while i < len && is_name_char(bytes[i]) {
                i += 1;
            }
            let k_end = i;
            if k_start == k_end {
                return None;
            }
            while i < len && is_ws(bytes[i]) {
                i += 1;
            }
            if i >= len || bytes[i] != b'=' {
                return None;
            }
            i += 1;
            while i < len && is_ws(bytes[i]) {
                i += 1;
            }
            if i >= len || (bytes[i] != b'"' && bytes[i] != b'\'') {
                return None;
            }
            let quote = bytes[i];
            i += 1;
            let v_start = i;
            while i < len && bytes[i] != quote {
                i += 1;
            }
            if i >= len {
                return None;
            }
            let v_end = i;
            i += 1;
            attrs.push((k_start..k_end, v_start..v_end));
        }
        let open_end = i;
        let idx = nodes.len();
        nodes.push(XmlNode {
            tag: tag_start..tag_end,
            open_start,
            open_end,
            close_start: open_end,
            close_end: open_end,
            self_closing,
            attrs,
            children: Vec::new(),
        });
        if let Some(&parent) = stack.last() {
            nodes[parent].children.push(idx);
        } else if root.is_none() {
            root = Some(idx);
        }
        if !self_closing {
            stack.push(idx);
        }
    }

    if !stack.is_empty() {
        return None;
    }
    let root_idx = root?;
    if nodes[root_idx].tag_str(src) != "svg" {
        return None;
    }
    Some((nodes, root_idx))
}

fn extract_url_refs(s: &str, out: &mut Vec<String>) {
    let mut rest = s;
    while let Some(pos) = rest.find("url(") {
        rest = &rest[pos + 4..];
        let trimmed = rest.trim_start();
        let after_quote = if let Some(r) = trimmed.strip_prefix('"') {
            r.trim_start()
        } else if let Some(r) = trimmed.strip_prefix('\'') {
            r.trim_start()
        } else {
            trimmed
        };
        if let Some(after_hash) = after_quote.strip_prefix('#') {
            let end = after_hash
                .find(|c: char| matches!(c, ')' | '"' | '\'' | ' ' | '\t' | '\n' | '\r'))
                .unwrap_or(after_hash.len());
            if end > 0 {
                out.push(after_hash[..end].to_string());
            }
        }
    }
}

fn extract_node_attr_refs(src: &str, node: &XmlNode, out: &mut Vec<String>) {
    for (k_range, v_range) in &node.attrs {
        let k = &src[k_range.clone()];
        let v = &src[v_range.clone()];
        if matches!(k, "href" | "xlink:href") {
            if let Some(id) = v.trim().strip_prefix('#')
                && !id.is_empty()
            {
                out.push(id.to_string());
            }
        } else if v.contains("url(") {
            extract_url_refs(v, out);
        }
    }
}

fn extract_subtree_refs(
    src: &str,
    nodes: &[XmlNode],
    root_idx: usize,
    self_id: Option<&str>,
    out: &mut Vec<String>,
) {
    let mut stack = vec![root_idx];
    while let Some(idx) = stack.pop() {
        let node = &nodes[idx];
        extract_node_attr_refs(src, node, out);
        for &child in node.children.iter().rev() {
            stack.push(child);
        }
    }
    if let Some(sid) = self_id {
        out.retain(|r| r != sid);
    }
}

fn parse_number_list(s: &str) -> Option<Vec<f64>> {
    let mut nums = Vec::new();
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        while i < len && (is_ws(bytes[i]) || bytes[i] == b',') {
            i += 1;
        }
        if i >= len {
            break;
        }
        let start = i;
        if bytes[i] == b'+' || bytes[i] == b'-' {
            i += 1;
        }
        let mut has_digit = false;
        while i < len && bytes[i].is_ascii_digit() {
            has_digit = true;
            i += 1;
        }
        if i < len && bytes[i] == b'.' {
            i += 1;
            while i < len && bytes[i].is_ascii_digit() {
                has_digit = true;
                i += 1;
            }
        }
        if !has_digit {
            return None;
        }
        if i < len && (bytes[i] == b'e' || bytes[i] == b'E') {
            let exp_start = i;
            i += 1;
            if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
                i += 1;
            }
            let mut exp_digits = false;
            while i < len && bytes[i].is_ascii_digit() {
                exp_digits = true;
                i += 1;
            }
            if !exp_digits {
                i = exp_start;
            }
        }
        let val = s[start..i].parse::<f64>().ok()?;
        if !val.is_finite() {
            return None;
        }
        nums.push(val);
    }
    Some(nums)
}

fn parse_transform(s: &str) -> Option<Affine> {
    let mut acc = Affine::IDENTITY;
    let mut rest = s.trim();
    while !rest.is_empty() {
        let paren = rest.find('(')?;
        let name = rest[..paren].trim();
        let after_open = &rest[paren + 1..];
        let close = after_open.find(')')?;
        let args = parse_number_list(&after_open[..close])?;
        let step = match name {
            "matrix" if args.len() == 6 => {
                Affine::new([args[0], args[1], args[2], args[3], args[4], args[5]])
            }
            "translate" if args.len() == 1 => Affine::translate((args[0], 0.0)),
            "translate" if args.len() == 2 => Affine::translate((args[0], args[1])),
            "scale" if args.len() == 1 => Affine::scale(args[0]),
            "scale" if args.len() == 2 => Affine::scale_non_uniform(args[0], args[1]),
            "rotate" if args.len() == 1 => Affine::rotate(args[0].to_radians()),
            "rotate" if args.len() == 3 => {
                let rad = args[0].to_radians();
                Affine::translate((args[1], args[2]))
                    * Affine::rotate(rad)
                    * Affine::translate((-args[1], -args[2]))
            }
            "skewX" if args.len() == 1 => Affine::skew(args[0].to_radians().tan(), 0.0),
            "skewY" if args.len() == 1 => Affine::skew(0.0, args[0].to_radians().tan()),
            _ => return None,
        };
        acc *= step;
        rest = after_open[close + 1..].trim_start();
        if let Some(r) = rest.strip_prefix(',') {
            rest = r.trim_start();
        }
    }
    Some(acc)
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

fn parse_f64_attr(src: &str, node: &XmlNode, name: &str) -> Option<f64> {
    let raw = node.attr(src, name)?.trim();
    let v = raw.parse::<f64>().ok()?;
    v.is_finite().then_some(v)
}

#[derive(Debug, Clone, Copy)]
struct StrokeState {
    has_stroke: bool,
    width: Option<f64>,
    miter: Option<f64>,
    round_or_bevel: bool,
    unknown: bool,
}

impl Default for StrokeState {
    fn default() -> Self {
        Self {
            has_stroke: false,
            width: Some(1.0),
            miter: Some(4.0),
            round_or_bevel: false,
            unknown: false,
        }
    }
}

impl StrokeState {
    fn apply(mut self, src: &str, node: &XmlNode) -> Self {
        if let Some(style) = node.attr(src, "style")
            && style.contains("stroke")
        {
            self.unknown = true;
            return self;
        }
        if let Some(stroke) = node.attr(src, "stroke") {
            self.has_stroke = stroke.trim() != "none";
        }
        if let Some(raw) = node.attr(src, "stroke-width") {
            match raw.trim().parse::<f64>() {
                Ok(v) if v.is_finite() => self.width = Some(v.abs()),
                _ => self.unknown = true,
            }
        }
        if let Some(join) = node.attr(src, "stroke-linejoin").map(str::trim) {
            self.round_or_bevel = matches!(join, "round" | "bevel");
        }
        if let Some(raw) = node.attr(src, "stroke-miterlimit") {
            match raw.trim().parse::<f64>() {
                Ok(v) if v.is_finite() => self.miter = Some(v.abs().max(1.0)),
                _ => self.unknown = true,
            }
        }
        self
    }

    fn inflate_local(self) -> Option<f64> {
        if self.unknown {
            return None;
        }
        if !self.has_stroke {
            return Some(0.0);
        }
        let width = self.width?.max(0.5);
        let join_mult = if self.round_or_bevel {
            1.0
        } else {
            self.miter?
        };
        let mult = join_mult.max(1.42);
        let pad = 0.5 * width * mult + 0.5;
        pad.is_finite().then_some(pad)
    }
}

fn parse_path_bbox(d: &str) -> Option<(Option<Rect>, u32)> {
    let path = BezPath::from_svg(d).ok()?;
    let segments = path.elements().len() as u32;
    if segments == 0 {
        return Some((None, 0));
    }
    let bb = path.bounding_box();
    if !bb.x0.is_finite() || !bb.y0.is_finite() || !bb.x1.is_finite() || !bb.y1.is_finite() {
        return None;
    }
    Some((Some(bb), segments))
}

fn rects_intersect(a: Rect, b: Rect) -> bool {
    a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0
}

fn rect_union_opt(a: Option<Rect>, b: Option<Rect>) -> Option<Rect> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.union(y)),
        (Some(x), None) | (None, Some(x)) => Some(x),
        (None, None) => None,
    }
}

fn rect_intersect_strict(a: Rect, b: Rect) -> Rect {
    let x0 = a.x0.max(b.x0);
    let y0 = a.y0.max(b.y0);
    let x1 = a.x1.min(b.x1);
    let y1 = a.y1.min(b.y1);
    if x1 < x0 || y1 < y0 {
        Rect::new(0.0, 0.0, -1.0, -1.0)
    } else {
        Rect::new(x0, y0, x1, y1)
    }
}

fn is_empty_rect(r: Rect) -> bool {
    r.x1 < r.x0 || r.y1 < r.y0
}

#[derive(Debug)]
struct DefGroup {
    open_tag: Range<usize>,
    close_tag: Range<usize>,
    items: Vec<usize>,
}

#[derive(Debug)]
struct DefItem {
    id: Option<String>,
    byte_range: Range<usize>,
    refs: Vec<String>,
}

#[derive(Debug)]
enum BodyNode {
    Group {
        open_tag: Range<usize>,
        close_tag: Range<usize>,
        refs: Vec<String>,
        bbox: Option<Rect>,
        empty_clip: bool,
        children: Vec<usize>,
    },
    Leaf {
        byte_range: Range<usize>,
        refs: Vec<String>,
        bbox: Option<Rect>,
        provably_empty: bool,
    },
}

pub struct SvgScene {
    src: String,
    root_open_prefix: String,
    root_self_closing: bool,
    root_refs: Vec<String>,
    body_nodes: Vec<BodyNode>,
    body_roots: Vec<usize>,
    def_groups: Vec<DefGroup>,
    def_items: Vec<DefItem>,
    def_by_id: HashMap<String, usize>,
}

impl SvgScene {
    pub fn parse(mut src: String) -> Result<Self, String> {
        src.shrink_to_fit();
        let Some((nodes, root_idx)) = parse_xml(&src) else {
            return Err(src);
        };
        let root = &nodes[root_idx];
        let root_open_prefix = build_root_prefix(&src, root);
        let root_self_closing = root.self_closing;
        let mut root_refs = Vec::new();
        extract_node_attr_refs(&src, root, &mut root_refs);

        if root_self_closing {
            return Ok(Self {
                src,
                root_open_prefix,
                root_self_closing: true,
                root_refs,
                body_nodes: Vec::new(),
                body_roots: Vec::new(),
                def_groups: Vec::new(),
                def_items: Vec::new(),
                def_by_id: HashMap::new(),
            });
        }

        let mut def_groups: Vec<DefGroup> = Vec::new();
        let mut def_items: Vec<DefItem> = Vec::new();
        let mut def_by_id: HashMap<String, usize> = HashMap::new();
        // (local_bbox, has_own_transform) for defs referenced by `<use>`.
        let mut glyph_bboxes: HashMap<String, (Option<Rect>, bool)> = HashMap::new();
        let mut raw_clip_info: HashMap<String, (Option<Rect>, Option<String>)> = HashMap::new();
        let mut body_xml_indices: Vec<usize> = Vec::new();

        for &child_idx in &root.children {
            let child = &nodes[child_idx];
            if child.tag_str(&src) == "defs" {
                if child.self_closing {
                    continue;
                }
                let mut group_items = Vec::new();
                for &def_idx in &child.children {
                    let def_node = &nodes[def_idx];
                    let id = def_node.attr(&src, "id").map(str::to_string);
                    let mut refs = Vec::new();
                    extract_subtree_refs(&src, &nodes, def_idx, id.as_deref(), &mut refs);

                    if let Some(ref def_id) = id {
                        match def_node.tag_str(&src) {
                            "path" => {
                                let has_own_transform = def_node.attr(&src, "transform").is_some();
                                let has_own_filter = def_node.attr(&src, "filter").is_some();
                                let local_transform = match def_node.attr(&src, "transform") {
                                    Some(t) => parse_transform(t),
                                    None => Some(Affine::IDENTITY),
                                };
                                let stroke_pad =
                                    StrokeState::default().apply(&src, def_node).inflate_local();
                                let parsed_bb = if has_own_filter {
                                    None
                                } else if def_node.attr(&src, "d").map(str::trim) == Some("") {
                                    Some(Rect::new(0.0, 0.0, -1.0, -1.0))
                                } else {
                                    match (
                                        def_node
                                            .attr(&src, "d")
                                            .and_then(parse_path_bbox)
                                            .and_then(|(b, _)| b),
                                        local_transform,
                                        stroke_pad,
                                    ) {
                                        (Some(mut bb), Some(t), Some(pad)) => {
                                            if pad > 0.0 {
                                                bb = bb.inflate(pad, pad);
                                            }
                                            Some(transform_rect(t, bb))
                                        }
                                        _ => None,
                                    }
                                };
                                glyph_bboxes
                                    .insert(def_id.clone(), (parsed_bb, has_own_transform));
                            }
                            "g" => {
                                let bb = compute_type3_def_bbox(&src, &nodes, def_idx);
                                glyph_bboxes.insert(def_id.clone(), (bb, true));
                            }
                            "clipPath" => {
                                let parent_clip_id = def_node
                                    .attr(&src, "clip-path")
                                    .and_then(first_url_ref);
                                let own_bb = compute_clip_path_bbox(&src, &nodes, def_idx);
                                raw_clip_info.insert(def_id.clone(), (own_bb, parent_clip_id));
                            }
                            _ => {}
                        }
                    }

                    let item_idx = def_items.len();
                    if let Some(ref def_id) = id {
                        def_by_id.insert(def_id.clone(), item_idx);
                    }
                    def_items.push(DefItem {
                        id,
                        byte_range: def_node.byte_range(),
                        refs,
                    });
                    group_items.push(item_idx);
                }
                def_groups.push(DefGroup {
                    open_tag: child.open_start..child.open_end,
                    close_tag: child.close_start..child.close_end,
                    items: group_items,
                });
            } else {
                body_xml_indices.push(child_idx);
            }
        }

        let clip_bboxes = resolve_clip_bboxes(&raw_clip_info);

        let root_stroke = StrokeState::default().apply(&src, root);
        let root_filter = root.attr(&src, "filter").is_some();
        let (body_nodes, body_roots) = build_body_tree(
            &src,
            &nodes,
            &body_xml_indices,
            root_stroke,
            root_filter,
            &glyph_bboxes,
            &clip_bboxes,
        );

        Ok(Self {
            src,
            root_open_prefix,
            root_self_closing: false,
            root_refs,
            body_nodes,
            body_roots,
            def_groups,
            def_items,
            def_by_id,
        })
    }

    pub fn crop(&self, left: f64, top: f64, right: f64, bottom: f64) -> String {
        let x = round3(left);
        let y = round3(top);
        let w = round3(right - left);
        let h = round3(bottom - top);
        let header = format!(
            "{} viewBox=\"{} {} {} {}\" width=\"{}\" height=\"{}\"{}",
            self.root_open_prefix,
            fmt_num(x),
            fmt_num(y),
            fmt_num(w),
            fmt_num(h),
            fmt_num(w),
            fmt_num(h),
            if self.root_self_closing { "/>" } else { ">" }
        );
        if self.root_self_closing {
            return header;
        }

        let clip = Rect::new(
            left.min(right),
            top.min(bottom),
            left.max(right),
            top.max(bottom),
        );

        let mut out = String::with_capacity(header.len() + 4096);
        out.push_str(&header);

        let mut needed_ids: Vec<String> = self.root_refs.clone();
        emit_body_tree(
            &self.src,
            &self.body_nodes,
            &self.body_roots,
            clip,
            &mut out,
            &mut needed_ids,
        );

        let mut kept_defs = vec![false; self.def_items.len()];
        let mut queue: VecDeque<usize> = VecDeque::new();
        for (idx, item) in self.def_items.iter().enumerate() {
            if item.id.is_none() {
                kept_defs[idx] = true;
                queue.push_back(idx);
            }
        }
        for id in &needed_ids {
            if let Some(&idx) = self.def_by_id.get(id)
                && !kept_defs[idx]
            {
                kept_defs[idx] = true;
                queue.push_back(idx);
            }
        }
        while let Some(idx) = queue.pop_front() {
            for dep in &self.def_items[idx].refs {
                if let Some(&dep_idx) = self.def_by_id.get(dep)
                    && !kept_defs[dep_idx]
                {
                    kept_defs[dep_idx] = true;
                    queue.push_back(dep_idx);
                }
            }
        }

        for group in &self.def_groups {
            let any_kept = group.items.iter().any(|&idx| kept_defs[idx]);
            if !any_kept {
                continue;
            }
            out.push_str(&self.src[group.open_tag.clone()]);
            for &idx in &group.items {
                if kept_defs[idx] {
                    let item = &self.def_items[idx];
                    out.push_str(&self.src[item.byte_range.clone()]);
                }
            }
            out.push_str(&self.src[group.close_tag.clone()]);
        }

        out.push_str("</svg>");
        out
    }
}

enum EmitTask {
    Enter(usize),
    Exit {
        body_idx: usize,
        start_len: usize,
        refs_start: usize,
    },
}

fn emit_body_tree(
    src: &str,
    body_nodes: &[BodyNode],
    body_roots: &[usize],
    clip: Rect,
    out: &mut String,
    needed_ids: &mut Vec<String>,
) {
    let mut stack: Vec<EmitTask> = Vec::with_capacity(body_roots.len());
    for &root_idx in body_roots.iter().rev() {
        stack.push(EmitTask::Enter(root_idx));
    }
    let mut group_emitted: Vec<bool> = Vec::new();

    while let Some(task) = stack.pop() {
        match task {
            EmitTask::Enter(idx) => match &body_nodes[idx] {
                BodyNode::Leaf {
                    byte_range,
                    refs,
                    bbox,
                    provably_empty,
                } => {
                    if *provably_empty {
                        continue;
                    }
                    if let Some(b) = bbox
                        && !rects_intersect(*b, clip)
                    {
                        continue;
                    }
                    out.push_str(&src[byte_range.clone()]);
                    needed_ids.extend(refs.iter().cloned());
                    if let Some(flag) = group_emitted.last_mut() {
                        *flag = true;
                    }
                }
                BodyNode::Group {
                    open_tag,
                    bbox,
                    empty_clip,
                    children,
                    ..
                } => {
                    if *empty_clip {
                        continue;
                    }
                    if let Some(b) = bbox
                        && !rects_intersect(*b, clip)
                    {
                        continue;
                    }
                    let start_len = out.len();
                    let refs_start = needed_ids.len();
                    out.push_str(&src[open_tag.clone()]);
                    group_emitted.push(false);
                    stack.push(EmitTask::Exit {
                        body_idx: idx,
                        start_len,
                        refs_start,
                    });
                    for &child_idx in children.iter().rev() {
                        stack.push(EmitTask::Enter(child_idx));
                    }
                }
            },
            EmitTask::Exit {
                body_idx,
                start_len,
                refs_start,
            } => {
                let any_child = group_emitted.pop().unwrap_or(false);
                if any_child {
                    let BodyNode::Group {
                        close_tag, refs, ..
                    } = &body_nodes[body_idx]
                    else {
                        unreachable!()
                    };
                    out.push_str(&src[close_tag.clone()]);
                    needed_ids.extend(refs.iter().cloned());
                    if let Some(parent_flag) = group_emitted.last_mut() {
                        *parent_flag = true;
                    }
                } else {
                    out.truncate(start_len);
                    needed_ids.truncate(refs_start);
                }
            }
        }
    }
}

enum BuildTask {
    Enter {
        xml_idx: usize,
        parent_group: Option<usize>,
        parent_transform: Option<Affine>,
        parent_clip: Option<Rect>,
        parent_stroke: StrokeState,
        inside_filter: bool,
    },
    Exit {
        body_idx: usize,
        effective_clip: Option<Rect>,
        in_filter: bool,
    },
}

fn build_body_tree(
    src: &str,
    nodes: &[XmlNode],
    root_xml_indices: &[usize],
    root_stroke: StrokeState,
    root_filter: bool,
    glyph_bboxes: &HashMap<String, (Option<Rect>, bool)>,
    clip_bboxes: &HashMap<String, Option<Rect>>,
) -> (Vec<BodyNode>, Vec<usize>) {
    let mut body_nodes: Vec<BodyNode> = Vec::new();
    let mut body_roots: Vec<usize> = Vec::with_capacity(root_xml_indices.len());
    let mut stack: Vec<BuildTask> = Vec::with_capacity(root_xml_indices.len());

    for &xml_idx in root_xml_indices.iter().rev() {
        stack.push(BuildTask::Enter {
            xml_idx,
            parent_group: None,
            parent_transform: Some(Affine::IDENTITY),
            parent_clip: None,
            parent_stroke: root_stroke,
            inside_filter: root_filter,
        });
    }

    while let Some(task) = stack.pop() {
        match task {
            BuildTask::Enter {
                xml_idx,
                parent_group,
                parent_transform,
                parent_clip,
                parent_stroke,
                inside_filter,
            } => {
                let node = &nodes[xml_idx];
                let tag = node.tag_str(src);

                let local_transform = match node.attr(src, "transform") {
                    Some(t) => parse_transform(t),
                    None => Some(Affine::IDENTITY),
                };
                let composed_transform = match (parent_transform, local_transform) {
                    (Some(p), Some(l)) => Some(p * l),
                    _ => None,
                };
                let effective_stroke = parent_stroke.apply(src, node);
                let in_filter = inside_filter || node.attr(src, "filter").is_some();

                let own_clip = match node.attr(src, "clip-path").and_then(first_url_ref) {
                    Some(clip_id) => match clip_bboxes.get(&clip_id).copied().flatten() {
                        Some(cb) => match composed_transform {
                            Some(t) if !is_empty_rect(cb) => Some(transform_rect(t, cb)),
                            Some(_) => Some(cb),
                            None => None,
                        },
                        None => None,
                    },
                    None => None,
                };
                let effective_clip = match (parent_clip, own_clip) {
                    (Some(a), Some(b)) => Some(rect_intersect_strict(a, b)),
                    (Some(a), None) | (None, Some(a)) => Some(a),
                    (None, None) => None,
                };

                if tag == "g" && !node.self_closing {
                    let mut refs = Vec::new();
                    extract_node_attr_refs(src, node, &mut refs);
                    let empty_clip = effective_clip.is_some_and(is_empty_rect);
                    let body_idx = body_nodes.len();
                    body_nodes.push(BodyNode::Group {
                        open_tag: node.open_start..node.open_end,
                        close_tag: node.close_start..node.close_end,
                        refs,
                        bbox: None,
                        empty_clip,
                        children: Vec::with_capacity(node.children.len()),
                    });
                    if let Some(pg) = parent_group {
                        if let BodyNode::Group { children, .. } = &mut body_nodes[pg] {
                            children.push(body_idx);
                        }
                    } else {
                        body_roots.push(body_idx);
                    }
                    stack.push(BuildTask::Exit {
                        body_idx,
                        effective_clip,
                        in_filter,
                    });
                    for &child_idx in node.children.iter().rev() {
                        stack.push(BuildTask::Enter {
                            xml_idx: child_idx,
                            parent_group: Some(body_idx),
                            parent_transform: composed_transform,
                            parent_clip: effective_clip,
                            parent_stroke: effective_stroke,
                            inside_filter: in_filter,
                        });
                    }
                    continue;
                }

                let mut refs = Vec::new();
                extract_subtree_refs(src, nodes, xml_idx, None, &mut refs);
                let mut provably_empty = effective_clip.is_some_and(is_empty_rect);

                let raw_bbox: Option<Rect> = if provably_empty {
                    Some(Rect::new(0.0, 0.0, -1.0, -1.0))
                } else if in_filter {
                    None
                } else {
                    match tag {
                        "use" => {
                            let target_id = node
                                .attr(src, "xlink:href")
                                .or_else(|| node.attr(src, "href"))
                                .and_then(|v| v.trim().strip_prefix('#'));
                            let target_entry =
                                target_id.and_then(|id| glyph_bboxes.get(id).copied());
                            match (
                                target_entry,
                                composed_transform,
                                effective_stroke.inflate_local(),
                            ) {
                                (Some((Some(bb), _)), _, _) if is_empty_rect(bb) => {
                                    provably_empty = true;
                                    Some(bb)
                                }
                                // If the referenced def has its own transform/group and an inherited
                                // stroke applies on `<use>`, the stroke scales inside the def's local
                                // coordinate system -> conservatively retain.
                                (Some((_, true)), _, _)
                                    if effective_stroke.has_stroke || effective_stroke.unknown =>
                                {
                                    None
                                }
                                (Some((Some(mut bb), _)), Some(t), Some(stroke_pad)) => {
                                    let ox = parse_f64_attr(src, node, "x").unwrap_or(0.0);
                                    let oy = parse_f64_attr(src, node, "y").unwrap_or(0.0);
                                    if ox != 0.0 || oy != 0.0 {
                                        bb = Rect::new(
                                            bb.x0 + ox,
                                            bb.y0 + oy,
                                            bb.x1 + ox,
                                            bb.y1 + oy,
                                        );
                                    }
                                    if stroke_pad > 0.0 {
                                        bb = bb.inflate(stroke_pad, stroke_pad);
                                    }
                                    Some(transform_rect(t, bb).inflate(AA_GUARD, AA_GUARD))
                                }
                                _ => None,
                            }
                        }
                        "path" => match node.attr(src, "d").and_then(parse_path_bbox) {
                            Some((Some(mut bb), _)) => {
                                match (composed_transform, effective_stroke.inflate_local()) {
                                    (Some(t), Some(stroke_pad)) => {
                                        if stroke_pad > 0.0 {
                                            bb = bb.inflate(stroke_pad, stroke_pad);
                                        }
                                        Some(transform_rect(t, bb).inflate(AA_GUARD, AA_GUARD))
                                    }
                                    _ => None,
                                }
                            }
                            Some((None, 0)) => {
                                provably_empty = true;
                                Some(Rect::new(0.0, 0.0, -1.0, -1.0))
                            }
                            _ => None,
                        },
                        "rect" => {
                            let x = parse_f64_attr(src, node, "x").unwrap_or(0.0);
                            let y = parse_f64_attr(src, node, "y").unwrap_or(0.0);
                            let w = parse_f64_attr(src, node, "width");
                            let h = parse_f64_attr(src, node, "height");
                            match (w, h, composed_transform, effective_stroke.inflate_local()) {
                                (Some(w), Some(h), Some(t), Some(stroke_pad))
                                    if w >= 0.0 && h >= 0.0 =>
                                {
                                    let mut bb = Rect::new(x, y, x + w, y + h);
                                    if stroke_pad > 0.0 {
                                        bb = bb.inflate(stroke_pad, stroke_pad);
                                    }
                                    Some(transform_rect(t, bb).inflate(AA_GUARD, AA_GUARD))
                                }
                                _ => None,
                            }
                        }
                        "image" => {
                            let x = parse_f64_attr(src, node, "x").unwrap_or(0.0);
                            let y = parse_f64_attr(src, node, "y").unwrap_or(0.0);
                            let w = parse_f64_attr(src, node, "width");
                            let h = parse_f64_attr(src, node, "height");
                            match (w, h, composed_transform) {
                                (Some(w), Some(h), Some(t)) if w >= 0.0 && h >= 0.0 => {
                                    let bb = Rect::new(x, y, x + w, y + h);
                                    Some(transform_rect(t, bb).inflate(AA_GUARD, AA_GUARD))
                                }
                                _ => None,
                            }
                        }
                        _ => None,
                    }
                };

                let bbox = match (raw_bbox, effective_clip) {
                    (Some(b), Some(c)) if !is_empty_rect(b) && !is_empty_rect(c) => {
                        let clipped = rect_intersect_strict(b, c.inflate(AA_GUARD, AA_GUARD));
                        if is_empty_rect(clipped) {
                            provably_empty = true;
                        }
                        Some(clipped)
                    }
                    (other, _) => other,
                };

                let body_idx = body_nodes.len();
                body_nodes.push(BodyNode::Leaf {
                    byte_range: node.byte_range(),
                    refs,
                    bbox,
                    provably_empty,
                });
                if let Some(pg) = parent_group {
                    if let BodyNode::Group { children, .. } = &mut body_nodes[pg] {
                        children.push(body_idx);
                    }
                } else {
                    body_roots.push(body_idx);
                }
            }
            BuildTask::Exit {
                body_idx,
                effective_clip,
                in_filter,
            } => {
                let final_bbox = {
                    let BodyNode::Group { children, .. } = &body_nodes[body_idx] else {
                        unreachable!()
                    };
                    let mut all_bounded = !in_filter;
                    let mut group_bbox: Option<Rect> = None;
                    for &child_idx in children {
                        match &body_nodes[child_idx] {
                            BodyNode::Group {
                                bbox, empty_clip, ..
                            } => {
                                if !*empty_clip {
                                    match bbox {
                                        Some(b) => {
                                            group_bbox = rect_union_opt(group_bbox, Some(*b))
                                        }
                                        None => all_bounded = false,
                                    }
                                }
                            }
                            BodyNode::Leaf {
                                bbox,
                                provably_empty,
                                ..
                            } => {
                                if !*provably_empty {
                                    match bbox {
                                        Some(b) => {
                                            group_bbox = rect_union_opt(group_bbox, Some(*b))
                                        }
                                        None => all_bounded = false,
                                    }
                                }
                            }
                        }
                    }
                    if !all_bounded {
                        None
                    } else {
                        match (group_bbox, effective_clip) {
                            (Some(b), Some(c)) if !is_empty_rect(c) => {
                                Some(rect_intersect_strict(b, c.inflate(AA_GUARD, AA_GUARD)))
                            }
                            (Some(b), _) => Some(b),
                            (None, _) => Some(Rect::new(0.0, 0.0, -1.0, -1.0)),
                        }
                    }
                };
                if let BodyNode::Group { bbox, .. } = &mut body_nodes[body_idx] {
                    *bbox = final_bbox;
                }
            }
        }
    }

    (body_nodes, body_roots)
}

fn compute_type3_def_bbox(src: &str, nodes: &[XmlNode], root_idx: usize) -> Option<Rect> {
    let mut acc: Option<Rect> = None;
    let mut stack: Vec<(usize, Affine, StrokeState)> =
        vec![(root_idx, Affine::IDENTITY, StrokeState::default())];
    while let Some((idx, parent_transform, parent_stroke)) = stack.pop() {
        let node = &nodes[idx];
        if node.attr(src, "filter").is_some() {
            return None;
        }
        let local = match node.attr(src, "transform") {
            Some(t) => parse_transform(t)?,
            None => Affine::IDENTITY,
        };
        let t = parent_transform * local;
        let stroke = parent_stroke.apply(src, node);
        match node.tag_str(src) {
            "g" => {
                for &child in &node.children {
                    stack.push((child, t, stroke));
                }
            }
            "path" => {
                let (bb_opt, _) = parse_path_bbox(node.attr(src, "d")?)?;
                if let Some(mut bb) = bb_opt {
                    let pad = stroke.inflate_local()?;
                    if pad > 0.0 {
                        bb = bb.inflate(pad, pad);
                    }
                    acc = rect_union_opt(acc, Some(transform_rect(t, bb)));
                }
            }
            "rect" => {
                let x = parse_f64_attr(src, node, "x").unwrap_or(0.0);
                let y = parse_f64_attr(src, node, "y").unwrap_or(0.0);
                let w = parse_f64_attr(src, node, "width")?;
                let h = parse_f64_attr(src, node, "height")?;
                let mut bb = Rect::new(x, y, x + w, y + h);
                let pad = stroke.inflate_local()?;
                if pad > 0.0 {
                    bb = bb.inflate(pad, pad);
                }
                acc = rect_union_opt(acc, Some(transform_rect(t, bb)));
            }
            "image" => {
                let x = parse_f64_attr(src, node, "x").unwrap_or(0.0);
                let y = parse_f64_attr(src, node, "y").unwrap_or(0.0);
                let w = parse_f64_attr(src, node, "width")?;
                let h = parse_f64_attr(src, node, "height")?;
                let bb = Rect::new(x, y, x + w, y + h);
                acc = rect_union_opt(acc, Some(transform_rect(t, bb)));
            }
            _ => return None,
        }
    }
    Some(acc.unwrap_or_else(|| Rect::new(0.0, 0.0, -1.0, -1.0)))
}

fn compute_clip_path_bbox(src: &str, nodes: &[XmlNode], idx: usize) -> Option<Rect> {
    let node = &nodes[idx];
    if let Some(units) = node.attr(src, "clipPathUnits")
        && units != "userSpaceOnUse"
    {
        return None;
    }
    let clip_t = match node.attr(src, "transform") {
        Some(t) => parse_transform(t)?,
        None => Affine::IDENTITY,
    };
    let mut acc: Option<Rect> = None;
    for &child_idx in &node.children {
        let child = &nodes[child_idx];
        let local = match child.attr(src, "transform") {
            Some(t) => parse_transform(t)?,
            None => Affine::IDENTITY,
        };
        let t = clip_t * local;
        match child.tag_str(src) {
            "path" => {
                let (bb_opt, _) = parse_path_bbox(child.attr(src, "d")?)?;
                if let Some(bb) = bb_opt {
                    acc = rect_union_opt(acc, Some(transform_rect(t, bb)));
                }
            }
            "rect" => {
                let x = parse_f64_attr(src, child, "x").unwrap_or(0.0);
                let y = parse_f64_attr(src, child, "y").unwrap_or(0.0);
                let w = parse_f64_attr(src, child, "width")?;
                let h = parse_f64_attr(src, child, "height")?;
                acc = rect_union_opt(acc, Some(transform_rect(t, Rect::new(x, y, x + w, y + h))));
            }
            _ => return None,
        }
    }
    Some(acc.unwrap_or_else(|| Rect::new(0.0, 0.0, -1.0, -1.0)))
}

// Iterative parent-chain resolution so deep acyclic PDF clip chains (e.g. 12,000+)
// never overflow the WASM call stack.
fn resolve_clip_bboxes(
    raw: &HashMap<String, (Option<Rect>, Option<String>)>,
) -> HashMap<String, Option<Rect>> {
    let mut resolved: HashMap<String, Option<Rect>> = HashMap::with_capacity(raw.len());
    let mut chain: Vec<String> = Vec::new();
    let mut in_chain: HashSet<String> = HashSet::new();

    for start in raw.keys() {
        if resolved.contains_key(start) {
            continue;
        }
        chain.clear();
        in_chain.clear();

        let mut cur = start.as_str();
        let base: Option<Rect>;
        loop {
            if let Some(&cached) = resolved.get(cur) {
                base = cached;
                break;
            }
            if !in_chain.insert(cur.to_string()) {
                // Cycle detected: treat cycle base as unbounded (conservative).
                base = None;
                break;
            }
            chain.push(cur.to_string());
            match raw.get(cur) {
                Some((_, Some(parent))) => {
                    cur = parent.as_str();
                }
                _ => {
                    base = None;
                    break;
                }
            }
        }

        let mut acc = base;
        for id in chain.iter().rev() {
            let own = raw.get(id).and_then(|(bb, _)| *bb);
            acc = match (own, acc) {
                (Some(a), Some(b)) => Some(rect_intersect_strict(a, b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };
            resolved.insert(id.clone(), acc);
        }
    }
    resolved
}

fn first_url_ref(v: &str) -> Option<String> {
    let mut refs = Vec::new();
    extract_url_refs(v, &mut refs);
    refs.into_iter().next()
}

fn build_root_prefix(src: &str, root: &XmlNode) -> String {
    let mut out = String::from("<svg");
    for (k_range, v_range) in &root.attrs {
        let k = &src[k_range.clone()];
        if matches!(k, "viewBox" | "width" | "height") {
            continue;
        }
        out.push(' ');
        out.push_str(k);
        out.push_str("=\"");
        out.push_str(&src[v_range.clone()]);
        out.push('"');
    }
    out
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

fn fmt_num(v: f64) -> String {
    if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

pub fn crop_svg_fallback(svg: &str, left: f64, top: f64, right: f64, bottom: f64) -> String {
    let Some(end) = svg.find('>') else {
        return svg.to_string();
    };
    let self_closing = end > 0 && svg.as_bytes()[end - 1] == b'/';
    let open = &svg[..if self_closing { end - 1 } else { end }];
    let mut cleaned = String::with_capacity(open.len());
    let bytes = open.as_bytes();
    let mut i = 0;
    while i < bytes.len() && !is_ws(bytes[i]) {
        cleaned.push(bytes[i] as char);
        i += 1;
    }
    while i < bytes.len() {
        while i < bytes.len() && is_ws(bytes[i]) {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let k_start = i;
        while i < bytes.len() && is_name_char(bytes[i]) {
            i += 1;
        }
        let k = &open[k_start..i];
        while i < bytes.len() && is_ws(bytes[i]) {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            break;
        }
        i += 1;
        while i < bytes.len() && is_ws(bytes[i]) {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let q = bytes[i];
        i += 1;
        let v_start = i;
        while i < bytes.len() && bytes[i] != q {
            i += 1;
        }
        let v_end = i.min(bytes.len());
        if i < bytes.len() {
            i += 1;
        }
        if !matches!(k, "viewBox" | "width" | "height") {
            cleaned.push(' ');
            cleaned.push_str(k);
            cleaned.push('=');
            cleaned.push(q as char);
            cleaned.push_str(&open[v_start..v_end]);
            cleaned.push(q as char);
        }
    }
    let x = round3(left);
    let y = round3(top);
    let w = round3(right - left);
    let h = round3(bottom - top);
    format!(
        "{} viewBox=\"{} {} {} {}\" width=\"{}\" height=\"{}\"{}{}",
        cleaned,
        fmt_num(x),
        fmt_num(y),
        fmt_num(w),
        fmt_num(h),
        fmt_num(w),
        fmt_num(h),
        if self_closing { "/>" } else { ">" },
        &svg[end + 1..]
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn culls_distant_glyphs_and_unused_defs() {
        let svg = r##"<svg viewBox="0 0 600 800" width="600" height="800" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#g0" transform="translate(50 100)" fill="#000000"/><use xlink:href="#g1" transform="translate(50 500)" fill="#000000"/><defs id="outline-glyph"><path id="g0" d="M0,0 L10,0 L10,12 L0,12 Z"/><path id="g1" d="M0,0 L10,0 L10,12 L0,12 Z"/></defs></svg>"##;
        let scene = SvgScene::parse(svg.to_string()).expect("parse");
        let cropped = scene.crop(0.0, 90.0, 600.0, 130.0);
        assert!(cropped.contains(r##"viewBox="0 90 600 40" width="600" height="40""##));
        assert!(cropped.contains(r##"xlink:href="#g0""##));
        assert!(cropped.contains(r##"id="g0""##));
        assert!(!cropped.contains(r##"xlink:href="#g1""##));
        assert!(!cropped.contains(r##"id="g1""##));
    }

    #[test]
    fn preserves_high_miter_overhang_and_inherited_group_stroke() {
        // High miter limit 100 on acute angle extending well past x=300
        let svg = r##"<svg viewBox="0 0 600 800" width="600" height="800" xmlns="http://www.w3.org/2000/svg"><path d="M100,200 L300,203 L100,206" fill="none" stroke="#000000" stroke-width="2" stroke-miterlimit="100"/><g stroke="#000000" stroke-width="10"><path d="M10,300 L100,300" fill="none"/></g></svg>"##;
        let scene = SvgScene::parse(svg.to_string()).expect("parse");
        let miter_crop = scene.crop(355.0, 200.0, 362.0, 206.0);
        assert!(miter_crop.contains("M100,200 L300,203 L100,206"));
        let inherited_crop = scene.crop(0.0, 293.0, 120.0, 296.0);
        assert!(inherited_crop.contains("M10,300 L100,300"));
    }

    #[test]
    fn handles_deep_clip_chains_without_stack_overflow() {
        let mut defs = String::new();
        for i in 0..12_000 {
            if i == 0 {
                defs.push_str(r##"<clipPath id="c0"><rect x="0" y="0" width="600" height="600"/></clipPath>"##);
            } else {
                defs.push_str(&format!(
                    r##"<clipPath id="c{i}" clip-path="url(#c{})"><rect x="0" y="0" width="600" height="600"/></clipPath>"##,
                    i - 1
                ));
            }
        }
        let svg = format!(
            r##"<svg viewBox="0 0 600 600" width="600" height="600" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#c11999)"><rect x="10" y="10" width="50" height="50" fill="#000"/></g><defs id="clip-path">{defs}</defs></svg>"##
        );
        let scene = SvgScene::parse(svg).expect("parse deep clips");
        let cropped = scene.crop(0.0, 0.0, 100.0, 100.0);
        assert!(cropped.contains(r##"id="c11999""##));
    }

    #[test]
    fn handles_deeply_nested_groups_without_depth_limit() {
        let depth = 2_000;
        let mut svg = String::from(r##"<svg viewBox="0 0 200 200" width="200" height="200" xmlns="http://www.w3.org/2000/svg">"##);
        for _ in 0..depth {
            svg.push_str("<g>");
        }
        svg.push_str(r##"<rect x="10" y="10" width="20" height="20" fill="#000"/><rect x="150" y="150" width="20" height="20" fill="#f00"/>"##);
        for _ in 0..depth {
            svg.push_str("</g>");
        }
        svg.push_str("</svg>");
        let scene = SvgScene::parse(svg).expect("parse deeply nested groups");
        let cropped = scene.crop(0.0, 0.0, 50.0, 50.0);
        assert!(cropped.contains(r##"x="10""##));
        assert!(!cropped.contains(r##"x="150""##));
    }

    #[test]
    fn preserves_spaced_url_pattern_and_filtered_defs() {
        let svg = r##"<svg viewBox="0 0 200 200" width="200" height="200" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><g><rect x="0" y="0" width="50" height="50" fill="url( #p0 )"/></g><use xlink:href="#fg"/><defs><pattern id="p0" width="20" height="20"><rect x="0" y="0" width="1" height="1" fill="#000"/></pattern><filter id="f0"><feOffset dx="-100" dy="-100"/></filter><g id="fg" filter="url(#f0)"><rect x="100" y="100" width="10" height="10" fill="#000"/></g></defs></svg>"##;
        let scene = SvgScene::parse(svg.to_string()).expect("parse");
        let cropped = scene.crop(0.0, 0.0, 10.0, 10.0);
        assert!(cropped.contains(r##"id="p0""##));
        assert!(cropped.contains(r##"id="fg""##));
        assert!(cropped.contains(r##"id="f0""##));
    }

    #[test]
    fn preserves_transformed_def_path_referenced_by_use() {
        let svg = r##"<svg viewBox="0 0 200 200" width="200" height="200" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#p0"/><defs><path id="p0" d="M0,0 L10,0 L10,10 L0,10 Z" transform="translate(100 100)"/></defs></svg>"##;
        let scene = SvgScene::parse(svg.to_string()).expect("parse");
        let cropped = scene.crop(95.0, 95.0, 115.0, 115.0);
        assert!(cropped.contains(r##"xlink:href="#p0""##));
        assert!(cropped.contains(r##"id="p0""##));
    }

    #[test]
    fn handles_self_closing_empty_svg() {
        let svg = r#"<svg viewBox="0 0 600 800" width="600" height="800" xmlns="http://www.w3.org/2000/svg"/>"#;
        let scene = SvgScene::parse(svg.to_string()).expect("parse");
        let cropped = scene.crop(10.0, 20.0, 110.0, 70.0);
        assert_eq!(
            cropped,
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="10 20 100 50" width="100" height="50"/>"#
        );
    }

    #[test]
    fn handles_cyclic_defs_without_infinite_loop() {
        let svg = r##"<svg viewBox="0 0 100 100" width="100" height="100" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#e0"/><defs id="type3-glyph"><g id="e0"><use xlink:href="#e1"/></g><g id="e1"><use xlink:href="#e0"/></g></defs></svg>"##;
        let scene = SvgScene::parse(svg.to_string()).expect("parse");
        let cropped = scene.crop(0.0, 0.0, 50.0, 50.0);
        assert!(cropped.contains(r##"id="e0""##));
        assert!(cropped.contains(r##"id="e1""##));
    }
}
