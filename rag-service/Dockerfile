FROM python:3.12-slim

WORKDIR /app

# Install dependencies first (cached layer)
# Install dependencies first (cached layer)
COPY pyproject.toml ./
RUN pip install --no-cache-dir --retries 5 --timeout 120 torch --index-url https://download.pytorch.org/whl/cpu
RUN pip install --no-cache-dir --retries 5 --timeout 120 .

COPY src/ ./src/
COPY data/ ./data/

EXPOSE 8000

CMD ["python", "-m", "src.main"]
