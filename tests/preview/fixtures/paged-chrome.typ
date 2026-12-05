#let dark = sys.inputs.at("theme", default: "light") == "dark"
#set page(width: 520pt, height: 690pt, margin: 48pt, fill: if dark { rgb("#17212f") } else { rgb("#fff4de") })
#set text(size: 16pt, fill: if dark { rgb("#eef2ff") } else { rgb("#231d12") })

= First bookmark <first>
A selectable paragraph at the beginning of the compiled document.

#link(<last>)[Jump to the final bookmark.]

#set page(fill: if dark { rgb("#17212f") } else { rgb("#242146") })

= Second bookmark <second>
== Nested bookmark <nested>
A second page with a nested outline entry from the same compiled document.

#set page(fill: if dark { rgb("#17212f") } else { rgb("#fff4de") })

= Final bookmark <last>
The verified target has a real page position.
