# Example: checking organizations against a registry

No operator is needed. At the moment of application the registration number (`reg_number`) and the name
(`legal_name`) are checked against the registry. If they match, the applicant gets a 90-day passport
at once. If not, a refusal with a reason. This verifier does not check people.

The registry in the example is the file `registry.json`. A real verifier would query a registry.

```
bun examples/registry/service.ts --data data/registry --port 7201 [--registry registry.json]
```
