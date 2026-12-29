FROM redis:7-alpine
ENTRYPOINT ["/bin/sh", "-c", "if [ \"$SCOPE_INPUT_behavior\" = fail ]; then echo 'fixture failure' >&2; exit 7; fi; sleep 2; mkdir -p /output/nested; printf '%s' \"$SCOPE_JOB_INPUT\" > /output/nested/result.json; printf '%s' \"$MODEL_NAME\" > /output/model.txt"]
