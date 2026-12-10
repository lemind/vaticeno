{{/* What every Node container reads: the shared settings, then the secrets. A workload's own env wins over both. */}}
{{- define "vaticeno.nodeEnvFrom" -}}
envFrom:
  - configMapRef:
      name: vaticeno-env
  - secretRef:
      name: vaticeno-secrets
{{- end }}

{{/* A Node process from the Node image: `script` under src/, `pooler` session or transaction (plan, "Database client"). */}}
{{- define "vaticeno.nodeContainer" -}}
- name: {{ .name }}
  image: {{ .root.Values.images.node }}
  imagePullPolicy: {{ .root.Values.images.pullPolicy }}
  command: [node, --import, tsx, {{ .script }}{{ range .args }}, {{ . }}{{ end }}]
  {{- include "vaticeno.nodeEnvFrom" . | nindent 2 }}
  ports:
    {{- with .root.Values.metricsPort }}
    - name: metrics
      containerPort: {{ . }}
    {{- end }}
    {{- with .httpPort }}
    - name: http
      containerPort: {{ . }}
    {{- end }}
  env:
    {{- with .root.Values.metricsPort }}
    - name: METRICS_PORT
      value: {{ . | quote }}
    {{- end }}
    - name: DATABASE_POOLER
      value: {{ .pooler | default "session" }}
    {{- if eq (.pooler | default "session") "transaction" }}
    - name: DATABASE_URL
      valueFrom:
        secretKeyRef:
          name: vaticeno-secrets
          key: DATABASE_URL_TRANSACTION
    {{- end }}
    {{- with .env }}
    {{- range $key, $value := . }}
    - name: {{ $key }}
      value: {{ $value | quote }}
    {{- end }}
    {{- end }}
{{- end }}

{{/* The statistics reader's and its rebuild's environment (statistics.yaml). */}}
{{- define "vaticeno.statsEnv" -}}
- name: KAFKA_BROKERS
  value: {{ $.Values.env.KAFKA_BROKERS | quote }}
- name: STATS_VERSION
  value: {{ $.Values.statistics.version | quote }}
- name: DATABASE_URL_STATS
  valueFrom:
    secretKeyRef:
      name: vaticeno-secrets
      key: DATABASE_URL_STATS
{{- with $.Values.metricsPort }}
- name: METRICS_PORT
  value: {{ . | quote }}
- name: LISTEN_HOST
  value: {{ $.Values.env.LISTEN_HOST | quote }}
{{- end }}
{{- end }}
