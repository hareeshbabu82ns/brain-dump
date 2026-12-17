FROM python:3.12-slim
WORKDIR /srv
# The procrastinate CLI (compose `worker`) does not import from the working directory the way
# uvicorn does, so put /srv on the path or it cannot load app.worker.queue.
ENV PYTHONPATH=/srv
COPY pyproject.toml .
RUN pip install --no-cache-dir .
COPY app ./app
COPY migrations ./migrations
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
