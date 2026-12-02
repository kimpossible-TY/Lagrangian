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

Escaped delimiter \` followed by visible prose.

``hidden_raw_double ` $x$ <eq:raw-double> @eq:raw-fence``

````text
hidden_raw_fence ``` $x$ <eq:raw-fence> @eq:raw-double
````

Prose after both raw delimiters.
