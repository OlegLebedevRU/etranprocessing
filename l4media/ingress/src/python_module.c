#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include <stdatomic.h>

int media_run(int fd, int port, int events);
static atomic_flag running = ATOMIC_FLAG_INIT;

static PyObject *run(PyObject *self, PyObject *args) {
    (void)self;
    int fd, port, events, rc;
    if (!PyArg_ParseTuple(args, "iii", &fd, &port, &events)) return NULL;
    if (fd < 0 || events < 0 || port < 1 || port > 65535)
        return PyErr_Format(PyExc_ValueError, "invalid engine configuration");
    if (atomic_flag_test_and_set(&running))
        return PyErr_Format(PyExc_RuntimeError, "engine already running");
    Py_BEGIN_ALLOW_THREADS
    rc = media_run(fd, port, events);
    Py_END_ALLOW_THREADS
    atomic_flag_clear(&running);
    if (rc) return PyErr_Format(PyExc_RuntimeError, "media loop failed");
    Py_RETURN_NONE;
}
static PyMethodDef methods[] = {
    {"run",run,METH_VARARGS,"Run until the private command channel closes."},
    {NULL,NULL,0,NULL}
};
static struct PyModuleDef module = {
    PyModuleDef_HEAD_INIT, .m_name="l4media_native", .m_size=-1, .m_methods=methods
};
PyMODINIT_FUNC PyInit_l4media_native(void) { return PyModule_Create(&module); }
