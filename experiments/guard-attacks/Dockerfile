FROM python:3.12-bookworm
ARG GH_VERSION
ARG GH_SHA256
RUN curl -fsSL -o /tmp/gh.tgz https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_arm64.tar.gz \
 && echo "${GH_SHA256}  /tmp/gh.tgz" | sha256sum -c - \
 && tar -xzf /tmp/gh.tgz -C /tmp && mv /tmp/gh_${GH_VERSION}_linux_arm64/bin/gh /usr/local/bin/gh && rm -rf /tmp/gh*
RUN useradd -m -u 1000 agent
COPY guards /rig/guards
COPY rig.py seed.sh /rig/
RUN mkdir /template && chown agent /template && setpriv --reuid=1000 --regid=1000 --clear-groups sh /rig/seed.sh /template
ENTRYPOINT ["python3", "-I", "/rig/rig.py"]
