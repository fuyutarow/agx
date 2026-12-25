bump: patch

`agx ws store` and `agx ws gc` no longer keep a folder for the ignored `*.pyc` files in `__pycache__`, at any depth: Python writes them again. Any other ignored file in `__pycache__`, and an ignored `.pyc` elsewhere, still keeps the folder.
