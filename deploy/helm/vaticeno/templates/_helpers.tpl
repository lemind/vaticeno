{{/* What every Node container reads: the shared settings. Secrets are named one by one (vaticeno.nodeSecrets). */}}
{{- define "vaticeno.nodeEnvFrom" -}}
envFrom:
  - configMapRef:
      name: vaticeno-env
{{- end }}

{{/* The X login and its keys, for the processes that post (bot, content jobs, repost consumer); never the web pods. */}}
{{- define "vaticeno.xSecrets" -}}
{{- list "X_BEARER_TOKEN" "X_BOT_USER_ID" "X_OAUTH2_CLIENT_ID" "X_OAUTH2_CLIENT_SECRET" "X_API_KEY" "X_API_KEY_SECRET" "X_ACCESS_TOKEN" "X_ACCESS_TOKEN_SECRET" "X_TOKEN_KEY" | join "," -}}
{{- end }}

{{/* Each key of vaticeno-secrets a process reads, by name: optional, so the config's own check names a missing one. */}}
{{- define "vaticeno.nodeSecrets" -}}
{{- range . }}
- name: {{ . }}
  valueFrom:
    secretKeyRef:
      name: vaticeno-secrets
      key: {{ . }}
      optional: true
{{- end }}
{{- end }}

{{/* No pod talks to the Kubernetes API, so none carries a token; every pod runs under the runtime's seccomp profile. */}}
{{- define "vaticeno.podSecurity" -}}
automountServiceAccountToken: false
securityContext:
  runAsNonRoot: true
  runAsUser: {{ .uid }}
  runAsGroup: {{ .uid }}
  fsGroup: {{ .uid }}
  seccompProfile:
    type: RuntimeDefault
{{- end }}

{{/* A container that can write only its volumes, with no capability and no way to gain one. */}}
{{- define "vaticeno.containerSecurity" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities:
    drop: [ALL]
{{- end }}

{{/* A Node process from the Node image: `script` under src/, `pooler` session or transaction (plan, "Database client"). */}}
{{- define "vaticeno.nodeContainer" -}}
- name: {{ .name }}
  image: {{ .root.Values.images.node }}
  imagePullPolicy: {{ .root.Values.images.pullPolicy }}
  command: [node, --import, tsx, {{ .script }}{{ range .args }}, {{ . }}{{ end }}]
  {{- include "vaticeno.nodeEnvFrom" . | nindent 2 }}
  {{- include "vaticeno.containerSecurity" . | nindent 2 }}
  volumeMounts:
    - name: tmp
      mountPath: /tmp # tsx's compile cache: the only path a Node process writes besides the bot's .state
    {{- range .mounts }}
    - {{ toYaml . | nindent 6 | trim }}
    {{- end }}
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
    - name: DATABASE_URL
      valueFrom:
        secretKeyRef:
          name: vaticeno-secrets
          key: {{ eq (.pooler | default "session") "transaction" | ternary "DATABASE_URL_TRANSACTION" "DATABASE_URL" }}
    {{- $secrets := concat (list "GEMINI_API_KEY" "SENTRY_DSN") (.secrets | default list) }}
    {{- if .x }}{{ $secrets = concat $secrets (splitList "," (include "vaticeno.xSecrets" .)) }}{{ end }}
    {{- include "vaticeno.nodeSecrets" $secrets | trim | nindent 4 }}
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

{{/* A changed env ConfigMap rolls the pods that read it: env from a ConfigMap is read once, at start (review V12). */}}
{{- define "vaticeno.envChecksum" -}}
annotations:
  checksum/env: {{ include (print .Template.BasePath "/configmap.yaml") . | sha256sum }}
{{- end }}
