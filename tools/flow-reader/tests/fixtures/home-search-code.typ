#let condition_probe(value) = value > 0
#let loop_condition() = false

#for i in range(5) [
  Loop result.
]

#if condition_probe(5) [Branch result.]

#while loop_condition() [
  Loop body.
]

Ordinary paragraph outside the code.
