# The largest window a read from a file's end takes
# (``records_from_end``), and how far past its start ``-c +N`` must begin
# before tail seeks there rather than reads through.
MAX_WINDOW = 1 << 20
