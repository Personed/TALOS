FROM python:3.12-slim
WORKDIR /worker
COPY requirements.txt .
# Install libraries at build time. Weights are only mounted at runtime.
ARG TORCH_INDEX=https://download.pytorch.org/whl/cpu
RUN pip install --no-cache-dir --index-url "${TORCH_INDEX}" torch==2.10.0 \
    && pip install --no-cache-dir -r requirements.txt
COPY worker.py .
ENV HOME=/tmp PYTHONDONTWRITEBYTECODE=1
USER 1000:1000
ENTRYPOINT ["python", "-u", "worker.py"]
