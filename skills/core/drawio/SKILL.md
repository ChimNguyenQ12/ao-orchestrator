---
name: drawio
description: Create or edit draw.io (diagrams.net) diagrams as .drawio files — architecture, network, infrastructure, flowcharts, sequence-style and org charts — that open in draw.io desktop, the web app and the VS Code extension. Use when the user asks for a draw.io/diagrams.net diagram or an editable architecture/network diagram.
license: MIT
---

# draw.io diagrams

A `.drawio` file is plain XML (`mxfile` → `diagram` → `mxGraphModel`). Write it directly; no tool is required to create it.

## File skeleton

```xml
<mxfile host="agent-orchestrator">
  <diagram id="main" name="Page-1">
    <mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" page="1" pageWidth="1169" pageHeight="827" math="0" shadow="0">
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <!-- shapes and edges go here, all with parent="1" (or a container's id) -->
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
```

Rules that keep the file valid:
- Every cell has a unique `id`. Cells `0` and `1` must exist exactly as above.
- A shape: `<mxCell id="web1" value="Web 1" style="..." vertex="1" parent="1"><mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>`
- An edge: `<mxCell id="e1" value="HTTPS" style="edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;endArrow=block;" edge="1" parent="1" source="lb" target="web1"><mxGeometry relative="1" as="geometry"/></mxCell>`
- Escape `&`, `<`, `>` and quotes inside `value` (`&amp;`, `&lt;` …). Use `&#xa;` for a line break, or `html=1` in the style and `<br>` written as `&lt;br&gt;`.
- Multiple pages = multiple `<diagram>` elements inside `<mxfile>`.

## Useful styles

| Purpose | style |
|---|---|
| Box | `rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;` |
| Server / VM | `shape=mxgraph.cisco.servers.fileserver;html=1;` or a box with `fillColor=#f5f5f5;` |
| Database | `shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=15;` |
| Cloud / Internet | `ellipse;shape=cloud;whiteSpace=wrap;html=1;` |
| User | `shape=umlActor;verticalLabelPosition=bottom;verticalAlign=top;html=1;` |
| Decision | `rhombus;whiteSpace=wrap;html=1;` |
| Group / zone (VLAN, subnet, cluster) | `rounded=1;whiteSpace=wrap;html=1;dashed=1;fillColor=none;verticalAlign=top;align=left;spacingLeft=8;` — then give member shapes `parent="<group id>"` and coordinates relative to the group |
| Note | `shape=note;whiteSpace=wrap;html=1;fillColor=#fff2cc;strokeColor=#d6b656;` |
| AWS / Azure / GCP / Kubernetes icons | `shape=mxgraph.aws4.…`, `mxgraph.azure.…`, `mxgraph.gcp2.…`, `mxgraph.kubernetes.icon;prIcon=pod` (names must exist in draw.io's libraries; fall back to plain boxes if unsure) |

Colors that read well together: blue `#dae8fc/#6c8ebf`, green `#d5e8d4/#82b366`, orange `#ffe6cc/#d79b00`, red `#f8cecc/#b85450`, purple `#e1d5e7/#9673a6`, grey `#f5f5f5/#666666`.

## Layout method

1. List the nodes and connections first (from the code, inventory or the user's description). Never invent hosts, IPs or links; mark unknowns as `?`.
2. Arrange in layers (left→right or top→bottom): users/internet → edge/LB → app → data. Use a 10 px grid; typical node 120×60, gaps ≥ 40 px.
3. Put related nodes inside group containers (network zones, clusters, environments).
4. Label edges with protocol/port when it matters (`HTTPS 443`, `TCP 6443`).
5. Add a small legend/title box when the diagram uses colors or abbreviations.

## Exporting (optional)

If draw.io desktop is installed, it can render images/PDF:
- Windows: `"C:\Program Files\draw.io\draw.io.exe" -x -f png -o out.png diagram.drawio`
- macOS: `/Applications/draw.io.app/Contents/MacOS/draw.io -x -f svg -o out.svg diagram.drawio`
- Linux: `drawio -x -f pdf -o out.pdf diagram.drawio` (headless servers need `xvfb-run`)

If it is not installed, deliver the `.drawio` file and say it opens at https://app.diagrams.net (File → Open) or in the VS Code "Draw.io Integration" extension.

## Checklist before handing over
- The file parses as XML; ids are unique; every edge's `source`/`target` exists.
- No overlapping shapes; labels fit (widen boxes instead of shrinking text).
- Report the file path and a one-line summary of what each page shows.
