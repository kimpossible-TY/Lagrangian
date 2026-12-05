#let dark = sys.inputs.at("theme", default: "light") == "dark"
#set page(width: 520pt, height: 690pt, margin: 48pt, fill: if dark { rgb("#17212f") } else { rgb("#fff4de") })
#set text(size: 16pt, fill: if dark { rgb("#eef2ff") } else { rgb("#231d12") })

= First section <first-section>
The first section introduces an argument.
== First proof target <first-proof>
The first proof has a visible destination.
== Repeated label <duplicate-proof>

#pagebreak()

= Second section <second-section>
The second section introduces another argument.
== Second proof target <second-proof>
The second proof has a visible destination.
== Repeated label <duplicate-proof>

#pagebreak()

= End of document
The final page provides space below the second proof destination.
#link(<second-section>)[Return to the second section]
